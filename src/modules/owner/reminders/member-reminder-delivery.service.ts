import { Injectable } from '@nestjs/common';
import {
	OrganizationMemberReminderChannel as ReminderChannel,
	OrganizationMemberReminderKind as ReminderKind,
	OrganizationMemberReminderStatus as ReminderStatus,
	OrganizationStatus,
	PrismaService,
	TenantTransactionService,
	ORGANIZATION_ENTITLEMENT,
	type OrganizationMemberReminderDelivery,
	type Prisma,
} from '@nexcoderw/gym-db';

import {
	ResendMemberReminderEmailService,
	type MemberReminderProviderOutcome,
} from '../../../infrastructure/email/resend-member-reminder-email.service.js';
import { memberToday } from '../members/owner-member-mapping.js';
import { memberMayReceiveEmailReminder } from './member-reminder-policy.js';

import { assertReminderDatabase } from './member-reminder-database.js';

const BATCH_SIZE = 25;
const MAX_ATTEMPTS = 3;
const LEASE_MS = 30_000;

export interface ReminderDeliveryResult {
	readonly claimed: number;
	readonly accepted: number;
	readonly skipped: number;
	readonly uncertain: number;
}

/** Run-once delivery process. A stale lease becomes UNCERTAIN, never an automatic resend. */
@Injectable()
export class MemberReminderDeliveryService {
	constructor(
		private readonly prisma: PrismaService,
		private readonly tenants: TenantTransactionService,
		private readonly email: ResendMemberReminderEmailService,
	) {}

	async runOnce(at?: Date): Promise<ReminderDeliveryResult> {
		await assertReminderDatabase(this.prisma, 'delivery');
		const now = at ?? new Date();
		await this.maintain({
			where: {
				kind: ReminderKind.MANUAL,
				channel: ReminderChannel.EMAIL,
				status: ReminderStatus.PROCESSING,
				leaseExpiresAt: { lte: now },
			},
			data: {
				status: ReminderStatus.UNCERTAIN,
				leaseExpiresAt: null,
				lastErrorCode: 'WORKER_LEASE_EXPIRED',
				messageSubject: null,
				messageBody: null,
			},
		});
		const syntheticQueued = await this.maintain({
			where: {
				kind: ReminderKind.MANUAL,
				channel: ReminderChannel.EMAIL,
				status: { in: [ReminderStatus.QUEUED, ReminderStatus.FAILED] },
				member: { is: { isSynthetic: true } },
			},
			data: {
				status: ReminderStatus.SKIPPED,
				nextAttemptAt: null,
				leaseExpiresAt: null,
				lastErrorCode: 'SYNTHETIC_MEMBER_BLOCKED',
				messageSubject: null,
				messageBody: null,
			},
		});
		const candidates = await this.prisma.organizationMemberReminderDelivery.findMany({
			where: {
				kind: ReminderKind.MANUAL,
				channel: ReminderChannel.EMAIL,
				status: { in: [ReminderStatus.QUEUED, ReminderStatus.FAILED] },
				attemptCount: { lt: MAX_ATTEMPTS },
				nextAttemptAt: { lte: now },
				member: { is: { isSynthetic: false } },
			},
			select: { id: true, organizationId: true, status: true, attemptCount: true },
			orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
			take: BATCH_SIZE,
		});
		let claimed = 0;
		let accepted = 0;
		let skipped = syntheticQueued.count;
		let uncertain = 0;
		for (const candidate of candidates) {
			const claimedAt = at ?? new Date();
			const lease = new Date(claimedAt.getTime() + LEASE_MS);
			const row = await this.tenants.run(
				{ organizationId: candidate.organizationId },
				async (tx) => {
					const result = await tx.organizationMemberReminderDelivery.updateMany({
						where: {
							id: candidate.id,
							organizationId: candidate.organizationId,
							kind: ReminderKind.MANUAL,
							channel: ReminderChannel.EMAIL,
							status: candidate.status,
							attemptCount: candidate.attemptCount,
							nextAttemptAt: { lte: claimedAt },
						},
						data: {
							status: ReminderStatus.PROCESSING,
							attemptCount: { increment: 1 },
							nextAttemptAt: null,
							leaseExpiresAt: lease,
							lastErrorCode: null,
						},
					});
					if (result.count !== 1) return null;
					const claimedRow = await tx.organizationMemberReminderDelivery.findFirst({
						where: { id: candidate.id, organizationId: candidate.organizationId },
						include: {
							member: {
								select: {
									isSynthetic: true,
									email: true,
									archivedAt: true,
									reminderEmailOptedOutAt: true,
									reminderEmailSuppressedAt: true,
								},
							},
							subscription: { select: { startDate: true, endDate: true, cancelledAt: true } },
							organization: {
								select: {
									name: true,
									status: true,
									featureEntitlements: {
										where: {
											organizationId: candidate.organizationId,
											featureKey: ORGANIZATION_ENTITLEMENT.remindersSend,
											enabled: true,
											AND: [
												{ OR: [{ startsAt: null }, { startsAt: { lte: claimedAt } }] },
												{ OR: [{ expiresAt: null }, { expiresAt: { gt: claimedAt } }] },
											],
										},
										select: { featureKey: true },
										take: 1,
									},
								},
							},
						},
					});
					if (!claimedRow) throw new Error('Claimed reminder disappeared.');
					return claimedRow;
				},
			);
			if (!row) continue;
			claimed += 1;
			if (
				row.status !== ReminderStatus.PROCESSING ||
				row.leaseExpiresAt?.getTime() !== lease.getTime()
			) {
				throw new Error('Reminder lease changed before submission.');
			}
			const today = memberToday(claimedAt);
			const endDate = row.subscription.endDate.toISOString().slice(0, 10);
			const eligible =
				row.kind === ReminderKind.MANUAL &&
				row.channel === ReminderChannel.EMAIL &&
				row.organization.featureEntitlements.length === 1 &&
				row.organization.status === OrganizationStatus.ACTIVE &&
				row.recipientEmail !== null &&
				memberMayReceiveEmailReminder(row.member, row.recipientEmail) &&
				row.dueDate.toISOString().slice(0, 10) <= today &&
				row.member.archivedAt === null &&
				row.member.reminderEmailOptedOutAt === null &&
				row.member.reminderEmailSuppressedAt === null &&
				row.subscription.cancelledAt === null &&
				row.subscription.startDate.toISOString().slice(0, 10) <= today &&
				endDate >= today &&
				endDate <= addDays(today, 14) &&
				row.messageSubject !== null &&
				row.messageBody !== null;
			if (
				!eligible ||
				row.recipientEmail === null ||
				row.messageSubject === null ||
				row.messageBody === null
			) {
				await this.finalize(row, lease, {
					status: ReminderStatus.SKIPPED,
					lastErrorCode: 'DELIVERY_INELIGIBLE',
					messageSubject: null,
					messageBody: null,
				});
				skipped += 1;
				continue;
			}
			let outcome: MemberReminderProviderOutcome;
			try {
				outcome = await this.email.send({
					recipient: row.recipientEmail,
					member: row.member,
					organizationName: row.organization.name,
					subject: row.messageSubject,
					body: row.messageBody,
					idempotencyKey: row.providerIdempotencyKey,
				});
			} catch {
				outcome = { kind: 'uncertain', code: 'PROVIDER_OUTCOME_UNKNOWN' };
			}
			if (outcome.kind === 'accepted') {
				await this.finalize(row, lease, {
					status: ReminderStatus.ACCEPTED,
					providerMessageId: outcome.messageId,
					acceptedAt: claimedAt,
					lastErrorCode: null,
					messageSubject: null,
					messageBody: null,
				});
				accepted += 1;
			} else if (outcome.kind === 'uncertain') {
				await this.finalize(row, lease, {
					status: ReminderStatus.UNCERTAIN,
					lastErrorCode: outcome.code,
					messageSubject: null,
					messageBody: null,
				});
				uncertain += 1;
			} else {
				const retry = outcome.retryable && row.attemptCount < MAX_ATTEMPTS;
				await this.finalize(row, lease, {
					status: ReminderStatus.FAILED,
					lastErrorCode: outcome.code,
					nextAttemptAt: retry
						? new Date(claimedAt.getTime() + 60_000 * 2 ** row.attemptCount)
						: null,
					...(retry ? {} : { messageSubject: null, messageBody: null }),
				});
			}
		}
		return { claimed, accepted, skipped, uncertain };
	}

	/** Only opaque work identifiers cross the discovery boundary. Recheck eligibility on write. */
	private async maintain({
		where,
		data,
	}: {
		where: Prisma.OrganizationMemberReminderDeliveryWhereInput;
		data: Prisma.OrganizationMemberReminderDeliveryUpdateManyMutationInput;
	}): Promise<{ count: number }> {
		const rows = await this.prisma.organizationMemberReminderDelivery.findMany({
			where,
			select: { organizationId: true, id: true },
			orderBy: { id: 'asc' },
			take: BATCH_SIZE,
		});
		const groups = new Map<string, string[]>();
		for (const row of rows) {
			const ids = groups.get(row.organizationId) ?? [];
			ids.push(row.id);
			groups.set(row.organizationId, ids);
		}
		let count = 0;
		for (const [organizationId, ids] of groups) {
			const changed = await this.tenants.run({ organizationId }, (tx) =>
				tx.organizationMemberReminderDelivery.updateMany({
					where: { ...where, organizationId, id: { in: ids } },
					data,
				}),
			);
			count += changed.count;
		}
		return { count };
	}

	private async finalize(
		row: OrganizationMemberReminderDelivery,
		lease: Date,
		data: Prisma.OrganizationMemberReminderDeliveryUpdateManyMutationInput,
	): Promise<void> {
		const result = await this.tenants.run({ organizationId: row.organizationId }, (tx) =>
			tx.organizationMemberReminderDelivery.updateMany({
				where: {
					id: row.id,
					organizationId: row.organizationId,
					status: ReminderStatus.PROCESSING,
					leaseExpiresAt: lease,
				},
				data: { ...data, leaseExpiresAt: null },
			}),
		);
		if (result.count !== 1) throw new Error('Reminder delivery finalization is uncertain.');
	}
}

function addDays(day: string, count: number): string {
	const value = new Date(`${day}T00:00:00.000Z`);
	value.setUTCDate(value.getUTCDate() + count);
	return value.toISOString().slice(0, 10);
}
