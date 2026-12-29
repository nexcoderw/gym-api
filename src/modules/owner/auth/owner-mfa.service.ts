import { randomBytes } from 'node:crypto';
import {
	Injectable,
	ServiceUnavailableException,
	UnauthorizedException,
	HttpException,
	HttpStatus,
} from '@nestjs/common';
import { OrganizationMembershipStatus, Prisma, PrismaService, UserStatus } from '@nexcoderw/gym-db';

import { RateLimitStorage } from '../../../infrastructure/rate-limit/rate-limit-storage.service.js';
import { PlatformTotpService } from '../../platform/auth/platform-totp.service.js';
import type { OwnerChallengeDto, OwnerMfaProofDto } from './dto/owner-mfa.dto.js';
import { OwnerSessionService } from './owner-session.service.js';
import { OwnerTokenService } from './owner-token.service.js';

interface Verified {
	status: 'authenticated';
	token: string;
	expiresAt: Date;
	recoveryCodes?: string[];
}

function invalid(): UnauthorizedException {
	return new UnauthorizedException({
		code: 'OWNER_MFA_INVALID',
		message: 'Verification failed. Check the code or restart sign-in.',
	});
}

@Injectable()
export class OwnerMfaService {
	constructor(
		private readonly prisma: PrismaService,
		private readonly tokens: OwnerTokenService,
		private readonly totp: PlatformTotpService,
		private readonly sessions: OwnerSessionService,
		private readonly limits: RateLimitStorage,
	) {}

	async begin(
		userId: string,
		issuedAt: Date,
		slug: string | undefined,
		invitation: boolean,
	): Promise<OwnerChallengeDto> {
		return this.prisma.$transaction(
			async (tx) => {
				const existing = await tx.ownerMfaCredential.findUnique({
					where: { userId },
					select: { userId: true },
				});
				return this.issue(tx, userId, issuedAt, slug ?? null, invitation, !existing);
			},
			{ isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
		);
	}

	private async issue(
		tx: Prisma.TransactionClient,
		userId: string,
		issuedAt: Date,
		portalSlug: string | null,
		invitation: boolean,
		setup: boolean,
	): Promise<OwnerChallengeDto> {
		const challengeToken = this.tokens.create();
		const expiresAt = new Date(issuedAt.getTime() + 300_000);
		const enrollment = setup ? this.totp.createEnrollment('owner:' + userId, 'Gym owner') : null;
		const data = {
			tokenDigest: this.tokens.mfaDigest('challenge', challengeToken),
			issuedAt,
			expiresAt,
			portalSlug,
			invitation,
			attempts: 0,
			encryptedSecret: enrollment ? Buffer.from(enrollment.encryptedSecret) : null,
			initializationVector: enrollment ? Buffer.from(enrollment.initializationVector) : null,
			authenticationTag: enrollment ? Buffer.from(enrollment.authenticationTag) : null,
			encryptionVersion: enrollment?.encryptionVersion ?? null,
			encryptionKeyId: enrollment?.encryptionKeyId ?? null,
		};
		await tx.ownerMfaChallenge.upsert({
			where: { userId },
			create: { userId, ...data },
			update: data,
		});
		return {
			status: 'mfa_required',
			challengeToken,
			expiresAt: expiresAt.toISOString(),
			...(enrollment ? { setupKey: enrollment.secret } : {}),
		};
	}

	async verify(input: OwnerMfaProofDto, slug?: string): Promise<OwnerChallengeDto | Verified> {
		const tokenDigest = this.tokens.mfaDigest('challenge', input.challengeToken);
		try {
			const pending = await this.prisma.ownerMfaChallenge.findUnique({
				where: { tokenDigest },
				select: { userId: true },
			});
			if (!pending) throw invalid();
			const quota = await this.limits.increment(
				this.tokens.rateLimitDigest('owner-mfa:' + pending.userId),
				300_000,
				10,
			);
			if (quota.isBlocked)
				throw new HttpException({ code: 'OWNER_MFA_LIMITED' }, HttpStatus.TOO_MANY_REQUESTS);
			const result = await this.prisma.$transaction(
				async (tx): Promise<OwnerChallengeDto | Verified | null> => {
					// Lock and charge the attempt before checking the proof. Returning null commits failed attempts.
					const reserved = await tx.ownerMfaChallenge.updateMany({
						where: {
							tokenDigest,
							portalSlug: slug ?? null,
							attempts: { lt: 5 },
							expiresAt: { gt: new Date() },
						},
						data: { attempts: { increment: 1 } },
					});
					if (reserved.count !== 1) return null;
					const challenge = await tx.ownerMfaChallenge.findUniqueOrThrow({
						where: { tokenDigest },
						include: {
							user: {
								select: {
									status: true,
									emailVerifiedAt: true,
									platformStaff: { select: { id: true } },
									passwordCredential: { select: { passwordChangedAt: true } },
									ownerMfaCredential: true,
								},
							},
						},
					});
					const { user, userId } = challenge;
					const now = new Date();
					if (
						challenge.expiresAt <= now ||
						challenge.issuedAt > now ||
						user.status !== UserStatus.ACTIVE ||
						!user.emailVerifiedAt ||
						user.platformStaff ||
						!user.passwordCredential ||
						user.passwordCredential.passwordChangedAt > challenge.issuedAt
					)
						return null;
					if (!challenge.invitation) {
						const membership = await tx.organizationMembership.findFirst({
							where: {
								userId,
								status: OrganizationMembershipStatus.ACTIVE,
								organization: slug ? { slug } : undefined,
								roles: { some: { organizationRole: { key: 'owner' } } },
							},
							select: { id: true },
						});
						if (!membership) return null;
					}
					const active = user.ownerMfaCredential;
					const setup = challenge.encryptedSecret !== null;
					if (input.code.length === 32) {
						if (!active || setup) return null;
						const digest = this.tokens.mfaDigest('recovery', userId + ':' + input.code);
						if (!active.recoveryDigests.includes(digest)) return null;
						// Recovery authorizes replacement only. Preserve the old factor until the new one is confirmed.
						await tx.ownerMfaCredential.update({
							where: { userId },
							data: { recoveryDigests: active.recoveryDigests.filter((item) => item !== digest) },
						});
						await tx.ownerSession.updateMany({
							where: { userId, revokedAt: null },
							data: { revokedAt: now },
						});
						return this.issue(
							tx,
							userId,
							challenge.issuedAt,
							challenge.portalSlug,
							challenge.invitation,
							true,
						);
					}
					const factor = setup ? challenge : active;
					if (
						!factor?.encryptedSecret ||
						!factor.authenticationTag ||
						!factor.initializationVector ||
						!factor.encryptionKeyId ||
						!factor.encryptionVersion
					)
						return null;
					const encrypted = {
						encryptedSecret: factor.encryptedSecret,
						authenticationTag: factor.authenticationTag,
						initializationVector: factor.initializationVector,
						encryptionKeyId: factor.encryptionKeyId,
						encryptionVersion: factor.encryptionVersion,
					};
					const proof = this.totp.verify(
						{ ...encrypted, platformStaffId: 'owner:' + userId },
						input.code,
						now,
					);
					if (!proof) return null;
					let recoveryCodes: string[] | undefined;
					if (setup) {
						recoveryCodes = Array.from({ length: 8 }, () => randomBytes(16).toString('hex'));
						const data = {
							...encrypted,
							verifiedAt: now,
							lastStep: proof.timeStep,
							recoveryDigests: recoveryCodes.map((code) =>
								this.tokens.mfaDigest('recovery', userId + ':' + code),
							),
						};
						await tx.ownerMfaCredential.upsert({
							where: { userId },
							create: { userId, ...data },
							update: data,
						});
					} else {
						const advanced = await tx.ownerMfaCredential.updateMany({
							where: { userId, lastStep: { lt: proof.timeStep } },
							data: { lastStep: proof.timeStep },
						});
						if (advanced.count !== 1) return null;
					}
					await tx.ownerMfaChallenge.delete({ where: { tokenDigest } });
					const session = await this.sessions.rotateVerified(tx, userId, now);
					return { status: 'authenticated', ...session, recoveryCodes };
				},
				{ isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
			);
			if (!result) throw invalid();
			return result;
		} catch (error: unknown) {
			if (error instanceof HttpException) throw error;
			throw new ServiceUnavailableException({ code: 'OWNER_MFA_UNAVAILABLE' });
		}
	}
}
