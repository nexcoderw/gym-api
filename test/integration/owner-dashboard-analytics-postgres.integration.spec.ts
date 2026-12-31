import { randomBytes, randomUUID } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { ConfigService } from '@nestjs/config';
import { jest } from '@jest/globals';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import {
	ORGANIZATION_ENTITLEMENT,
	MemberPeriodUnit,
	OrganizationMembershipStatus,
	UserStatus,
	OrganizationPaymentMethod,
	OrganizationPaymentRefundStatus,
	OrganizationPaymentStatus,
	OrganizationStatus,
	PrismaService,
	TenantTransactionService,
	type Prisma,
} from '@nexcoderw/gym-db';

import { OwnerReminderActivityService } from '../../src/modules/owner/reminders/owner-reminder-activity.service.js';
import { MemberReminderDeliveryService } from '../../src/modules/owner/reminders/member-reminder-delivery.service.js';
import { MemberReminderReconcilerService } from '../../src/modules/owner/reminders/member-reminder-reconciler.service.js';
import { ResendMemberReminderEmailService } from '../../src/infrastructure/email/resend-member-reminder-email.service.js';
import { ResendMemberReminderStatusService } from '../../src/infrastructure/email/resend-member-reminder-status.service.js';
import { PlatformOrganizationsService } from '../../src/modules/platform/organizations/platform-organizations.service.js';
import { configureApplication } from '../../src/app-bootstrap.js';
import { AppModule } from '../../src/app.module.js';
import { validateEnvironment } from '../../src/config/environment.validation.js';
import { RateLimitStorage } from '../../src/infrastructure/rate-limit/rate-limit-storage.service.js';
import { OwnerMfaService } from '../../src/modules/owner/auth/owner-mfa.service.js';
import { OwnerTokenService } from '../../src/modules/owner/auth/owner-token.service.js';
import { OwnerSessionService } from '../../src/modules/owner/auth/owner-session.service.js';
import { PlatformTotpService } from '../../src/modules/platform/auth/platform-totp.service.js';
import type { EnvironmentVariables } from '../../src/config/environment.types.js';
import { PlatformPasswordService } from '../../src/modules/platform/auth/platform-password.service.js';
import { HealthService } from '../../src/modules/health/health.service.js';
import { ReadinessService } from '../../src/modules/health/readiness.service.js';
import { OwnerDashboardAnalyticsService } from '../../src/modules/owner/dashboard/owner-dashboard-analytics.service.js';
import { OwnerPaymentsService } from '../../src/modules/owner/payments/owner-payments.service.js';
import { MemberPeriodUnit as RegistrationUnit } from '../../src/modules/owner/members/member-period.js';
import { OwnerPaymentReportsService } from '../../src/modules/owner/reports/owner-payment-reports.service.js';

// Never connect during the ordinary suite. The opt-in target must be the marked gym_test DB.
const postgresDescribe =
	process.env.OWNER_DASHBOARD_POSTGRES_TESTS === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

postgresDescribe('owner dashboard aggregates in disposable PostgreSQL', () => {
	let prisma: PrismaService;
	function fixtureIds() {
		return {
			gymId: randomUUID(),
			otherGymId: randomUUID(),
			actorId: randomUUID(),
			memberIds: [randomUUID(), randomUUID(), randomUUID()] as const,
			planIds: [randomUUID(), randomUUID(), randomUUID()] as const,
			subscriptionIds: [randomUUID(), randomUUID(), randomUUID()] as const,
		};
	}
	const paymentIds = [
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
	] as const;
	const allocationIds = [
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
	] as const;
	const refundId = randomUUID();
	let verified = false;
	let disconnect: (() => Promise<void>) | undefined;

	beforeAll(async () => {
		const databaseUrl = process.env.TEST_DATABASE_URL;
		const marker = process.env.TEST_DATABASE_MARKER;
		if (databaseUrl === undefined || marker === undefined) {
			throw new Error('TEST_DATABASE_URL and TEST_DATABASE_MARKER are required.');
		}
		const target = new URL(databaseUrl);
		const databaseName = decodeURIComponent(target.pathname.slice(1));
		const databaseUser = decodeURIComponent(target.username);
		if (
			!['postgres:', 'postgresql:'].includes(target.protocol) ||
			databaseName !== 'gym_test' ||
			!databaseUser.includes('test') ||
			!/^[-0-9a-f]{36}$/iu.test(marker) ||
			/(?:prod|production|live)/iu.test(`${target.hostname}/${databaseUser}`)
		) {
			throw new Error('A restricted, marked gym_test database is required.');
		}
		for (const name of ['DATABASE_URL', 'DIRECT_DATABASE_URL', 'SHADOW_DATABASE_URL']) {
			const value = process.env[name];
			if (value === undefined) continue;
			const reference = new URL(value);
			if (
				reference.hostname.replace('-pooler.', '.') === target.hostname.replace('-pooler.', '.') &&
				decodeURIComponent(reference.pathname) === decodeURIComponent(target.pathname)
			) {
				throw new Error(`TEST_DATABASE_URL must be separate from ${name}.`);
			}
		}
		prisma = new PrismaService({
			databaseUrl,
			poolMax: 3,
			connectionTimeoutMilliseconds: 30_000,
		});
		disconnect = () => prisma.$disconnect();
		await prisma.$connect();
		const identity = await prisma.$queryRaw<
			{
				name: string;
				role: string;
				comment: string | null;
				privileged: boolean;
			}[]
		>`
			SELECT current_database() AS name, current_user AS role,
				pg_catalog.shobj_description(d.oid, 'pg_database') AS comment,
				(r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
					OR r.rolbypassrls OR has_database_privilege(current_user, current_database(), 'CREATE')
					OR has_schema_privilege(current_user, 'public', 'CREATE')) AS privileged
			FROM pg_catalog.pg_database AS d
			JOIN pg_catalog.pg_roles AS r ON r.rolname = current_user
			WHERE d.datname = current_database()
		`;
		const connected = identity.at(0);
		if (identity.length !== 1 || connected === undefined) {
			throw new Error('Connected database failed the disposable test database safety check.');
		}
		if (
			connected.name !== databaseName ||
			connected.role !== databaseUser ||
			connected.comment !== `nexcode-gym:disposable-integration-test:${marker}` ||
			connected.privileged
		) {
			throw new Error('Connected database failed the disposable test database safety check.');
		}
		verified = true;
	}, 60_000);

	afterAll(async () => {
		await disconnect?.();
	});

	const apps = new Set<NestExpressApplication>();
	const start = async () => {
		if (!verified) throw new Error('Unverified test database.');
		const module = await Test.createTestingModule({ imports: [AppModule] })
			.overrideProvider(PrismaService)
			.useValue({
				$queryRaw: prisma.$queryRaw.bind(prisma),
				$executeRaw: prisma.$executeRaw.bind(prisma),
				user: { findUnique: () => Promise.resolve(null) },
			})
			.overrideProvider(PlatformPasswordService)
			.useValue({ dummyHash: 'fixture', verify: () => Promise.resolve(false) })
			.compile();
		const app = module.createNestApplication<NestExpressApplication>();
		apps.add(app);
		configureApplication(app, validateEnvironment({ NODE_ENV: 'test' }));
		await app.init();
		return app;
	};
	const login = (app: NestExpressApplication, email: string, ip: number) =>
		request(app.getHttpServer())
			.post('/api/v1/platform/auth/login')
			.set('Origin', 'http://localhost:4000')
			.set('X-Forwarded-For', `192.0.2.${String(ip)}`)
			.send({ email, password: 'fictional password' });

	if (process.env.GYM_EMPTY_SCHEMA === '1') {
		it('fails closed before authentication when the counter table is unavailable', async () => {
			const app = await start();
			try {
				const response = await login(app, 'missing@example.com', 1)
					.expect('Cache-Control', 'no-store')
					.expect(503);
				expect(response.body).toMatchObject({ error: { code: 'RATE_LIMIT_UNAVAILABLE' } });
				expect(response.text).not.toContain('rate_limit_windows');
				await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
			} finally {
				await app.close();
				apps.delete(app);
			}
		});

		it('rejects the empty schema while liveness remains available', async () => {
			await expect(new ReadinessService(prisma).check()).rejects.toMatchObject({ status: 503 });
			expect(new HealthService().getLiveness().status).toBe('ok');
		});
		return;
	}

	it('shares login and route limits across two applications and a restart', async () => {
		if (!verified) throw new Error('Unverified test database.');
		try {
			const first = await start();
			const second = await start();
			const email = `${randomUUID()}@example.com`;
			for (let i = 1; i <= 5; i++) await login(i % 2 ? first : second, email, i).expect(401);
			await login(second, email.toUpperCase(), 6).expect(429);
			await first.close();
			apps.delete(first);
			const restarted = await start();
			for (let i = 7; i <= 10; i++) await login(restarted, email, i).expect(429);
			await login(second, email, 11).expect('Retry-After', /^\d+$/u).expect(429);
			await login(restarted, 'other@example.com', 11).expect(401);
		} finally {
			for (const app of apps) await app.close();
		}
	});

	it('serializes concurrent reservations and preserves newer attempts on reset', async () => {
		if (!verified) throw new Error('Unverified test database.');
		const a = new RateLimitStorage(prisma);
		const b = new RateLimitStorage(prisma);
		const key = randomBytes(32).toString('hex');
		try {
			const results = await Promise.all(
				Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).increment(key, 60_000, 5)),
			);
			expect(results.filter((row) => !row.isBlocked)).toHaveLength(5);
			await prisma.$executeRaw`UPDATE rate_limit_windows SET expires_at = now() WHERE bucket = ${key}`;
			const clear = await a.reserveLogin(key, 60_000, 3, 'LIMIT');
			const latest = await b.reserveLogin(key, 60_000, 3, 'LIMIT');
			await clear();
			await latest();
			expect((await a.increment(key, 60_000, 3)).totalHits).toBe(1);
			const stale = await a.reserveLogin(key, 60_000, 3, 'LIMIT');
			await b.increment(key, 60_000, 3);
			await stale();
			expect((await b.increment(key, 60_000, 3)).isBlocked).toBe(true);
		} finally {
			a.onModuleDestroy();
			b.onModuleDestroy();
		}
	});

	if (process.env.GYM_EPHEMERAL_LEDGER === '1') {
		it('creates cookies only after a live owner login and rejects repeated proof', async () => {
			if (!verified) throw new Error('Unverified test database.');
			const module = await Test.createTestingModule({ imports: [AppModule] })
				.overrideProvider(PrismaService)
				.useValue({
					$queryRaw: prisma.$queryRaw.bind(prisma),
					$executeRaw: prisma.$executeRaw.bind(prisma),
					$transaction: prisma.$transaction.bind(prisma),
					user: prisma.user,
					ownerMfaChallenge: prisma.ownerMfaChallenge,
					ownerSession: prisma.ownerSession,
				})
				.compile();
			const app = module.createNestApplication<NestExpressApplication>();
			configureApplication(app, validateEnvironment({ NODE_ENV: 'test' }));
			await app.init();
			try {
				const now = new Date();
				const userId = randomUUID();
				const email = userId + '@example.com';
				const password = randomBytes(24).toString('hex');
				const passwordHash = await module.get(PlatformPasswordService).hash(Buffer.from(password));
				const organizationId = randomUUID();
				const organizationRoleId = randomUUID();
				const organizationMembershipId = randomUUID();
				await prisma.user.create({
					data: {
						id: userId,
						email,
						displayName: 'Test Owner',
						status: UserStatus.ACTIVE,
						emailVerifiedAt: now,
						passwordCredential: { create: { passwordHash, passwordChangedAt: now } },
					},
				});
				await prisma.organization.create({
					data: {
						id: organizationId,
						name: 'Test Gym',
						slug: 'owner-' + organizationId,
						status: OrganizationStatus.ACTIVE,
						activatedAt: now,
						createdAt: now,
						updatedAt: now,
					},
				});
				await prisma.organizationMembership.create({
					data: {
						id: organizationMembershipId,
						userId,
						organizationId,
						status: OrganizationMembershipStatus.ACTIVE,
						activatedAt: now,
						createdAt: now,
						updatedAt: now,
					},
				});
				await prisma.organizationRole.create({
					data: {
						id: organizationRoleId,
						organizationId,
						key: 'owner',
						name: 'Owner',
						isSystem: true,
					},
				});
				await prisma.organizationMembershipRole.create({
					data: { organizationId, organizationRoleId, organizationMembershipId },
				});
				const client = request(app.getHttpServer());
				const post = (path: string) =>
					client.post('/api/v1/owner/auth/' + path).set('Origin', 'http://localhost:4001');
				const challenge = await post('login')
					.send({ email, password })
					.expect(200)
					.expect('Cache-Control', 'no-store');
				expect(challenge.get('Set-Cookie')).toBeUndefined();
				const body: unknown = challenge.body;
				if (
					!body ||
					typeof body !== 'object' ||
					!('setupKey' in body) ||
					typeof body.setupKey !== 'string' ||
					!('challengeToken' in body) ||
					typeof body.challengeToken !== 'string'
				)
					throw new Error('Missing enrollment challenge');
				const code = new OTPAuth.TOTP({
					secret: OTPAuth.Secret.fromBase32(body.setupKey),
				}).generate();
				const proof = { challengeToken: body.challengeToken, code };
				await post('mfa/verify').send({ challengeToken: body.challengeToken }).expect(400);
				await post('mfa/verify').set('Origin', 'https://foreign.example').send(proof).expect(403);
				const verifiedResponse = await post('mfa/verify').send(proof).expect(200);
				const cookies = verifiedResponse.get('Set-Cookie') ?? [];
				expect(cookies).toHaveLength(2);
				const session = cookies.find((value) => value.startsWith('nexcode-owner-session='));
				if (!session?.includes('HttpOnly')) throw new Error('Missing protected cookie');
				await client
					.get('/api/v1/owner/auth/session')
					.set('Origin', 'http://localhost:4001')
					.set('Cookie', session.split(';')[0] ?? '')
					.expect(200);
				await post('mfa/verify').send(proof).expect(401);
			} finally {
				await app.close();
			}
		});
	}

	it('binds owner MFA once, rotates sessions and requires a new factor after recovery', async () => {
		if (!verified) throw new Error('Unverified test database.');
		const environment = validateEnvironment({ NODE_ENV: 'test' });
		const config = new ConfigService<EnvironmentVariables, true>(environment);
		const tokens = new OwnerTokenService(config);
		const sessions = new OwnerSessionService(config, prisma, tokens);
		const storage = new RateLimitStorage(prisma);
		const service = new OwnerMfaService(
			prisma,
			tokens,
			new PlatformTotpService(config),
			sessions,
			storage,
		);
		const userId = randomUUID();
		const now = new Date();
		const otp = (secret: string) =>
			new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate();
		try {
			await prisma.user.create({
				data: {
					id: userId,
					email: userId + '@example.invalid',
					displayName: 'Test Owner',
					status: UserStatus.ACTIVE,
					emailVerifiedAt: now,
					passwordCredential: {
						create: {
							passwordHash: environment.PLATFORM_AUTH_DUMMY_PASSWORD_HASH,
							passwordChangedAt: now,
						},
					},
				},
			});
			const begin = () => service.begin(userId, new Date(), 'soho', true);
			const previous = await begin();
			const initial = await begin();
			if (!initial.setupKey) throw new Error('Expected setup');
			const code = otp(initial.setupKey);
			const proof = { challengeToken: initial.challengeToken, code };
			await expect(
				service.verify({ ...proof, challengeToken: previous.challengeToken }, 'soho'),
			).rejects.toMatchObject({ status: 401 });
			await expect(service.verify(proof, 'other')).rejects.toMatchObject({ status: 401 });
			expect(await prisma.ownerSession.count({ where: { userId } })).toBe(0);
			const first = await service.verify(proof, 'soho');
			if (first.status !== 'authenticated' || !first.recoveryCodes?.[0])
				throw new Error('Missing recovery codes');
			expect(first.recoveryCodes).toHaveLength(8);
			await expect(sessions.authenticate(first.token)).resolves.toMatchObject({
				assurance: 'AAL2',
			});
			await expect(service.verify(proof, 'soho')).rejects.toMatchObject({ status: 401 });
			const next = await begin();
			expect(next.setupKey).toBeUndefined();
			await expect(
				service.verify({ challengeToken: next.challengeToken, code }, 'soho'),
			).rejects.toMatchObject({ status: 401 });
			const recover = { challengeToken: next.challengeToken, code: first.recoveryCodes[0] };
			const replacement = await service.verify(recover, 'soho');
			if (replacement.status !== 'mfa_required' || !replacement.setupKey)
				throw new Error('Missing replacement proof');
			await expect(sessions.authenticate(first.token)).rejects.toMatchObject({ status: 401 });
			await expect(service.verify(recover, 'soho')).rejects.toMatchObject({ status: 401 });
			const second = await service.verify(
				{ challengeToken: replacement.challengeToken, code: otp(replacement.setupKey) },
				'soho',
			);
			if (second.status !== 'authenticated') throw new Error('Missing session');
			expect(second.token === first.token).toBe(false);
			await sessions.revoke(second.token);
			await expect(sessions.authenticate(second.token)).rejects.toMatchObject({ status: 401 });
			const another = await begin();
			await expect(
				service.verify({ ...recover, challengeToken: another.challengeToken }, 'soho'),
			).rejects.toMatchObject({ status: 401 });
			const expired = await service.begin(userId, new Date(now.getTime() - 360000), 'soho', true);
			await expect(
				service.verify({ ...proof, challengeToken: expired.challengeToken }, 'soho'),
			).rejects.toMatchObject({ status: 401 });
		} finally {
			storage.onModuleDestroy();
		}
	});

	it('accepts the migrated schema through the restricted role', async () => {
		await expect(new ReadinessService(prisma).check()).resolves.toEqual({ status: 'ready' });
	});

	it('reconciles selected and comparison totals while excluding another gym', async () => {
		if (!verified) throw new Error('The test database was not verified.');
		const rollback = new Error('ROLL_BACK_DASHBOARD_FIXTURE');
		let assertionsCompleted = false;
		try {
			await prisma.$transaction(
				async (transaction) => {
					const ids = fixtureIds();
					const context = {
						organizationId: ids.gymId,
						actorUserId: ids.actorId,
						requestId: randomUUID(),
					};
					await seedFixture(transaction, ids);
					await transaction.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
					// Both services must read the same uncommitted fixture; the ledger is append-only.
					const tenants = {
						run: async <T>(
							scope: { organizationId: string },
							operation: (client: Prisma.TransactionClient) => Promise<T>,
						): Promise<T> => {
							await transaction.$queryRaw`
							SELECT set_config('app.current_organization_id', ${scope.organizationId}, true)
						`;
							return operation(transaction);
						},
					} as unknown as TenantTransactionService;
					await tenants.run({ organizationId: ids.otherGymId }, async (tx) => {
						expect(await tx.organizationPaymentRefund.count({ where: { id: refundId } })).toBe(0);
						expect(
							await tx.organizationPayment.count({ where: { id: { in: [...paymentIds] } } }),
						).toBe(1);
					});
					const dashboard = new OwnerDashboardAnalyticsService(tenants);
					const reports = new OwnerPaymentReportsService(tenants);
					const query = { fromDate: '2026-10-01', toDate: '2026-10-10' };
					const result = await dashboard.get(context, query, new Date('2026-10-22T08:00:00Z'));
					const selectedReport = await reports.summary(context, query);
					const comparisonReport = await reports.summary(context, {
						fromDate: result.period.comparisonFromDate,
						toDate: result.period.comparisonToDate,
					});

					expect(result.metrics.netCollected.currentRwf).toBe(selectedReport.netRwf);
					expect(result.metrics.netCollected.previousRwf).toBe(comparisonReport.netRwf);
					expect(result.metrics.settledPayments.current).toBe(selectedReport.settledPaymentCount);
					expect(result.metrics.settledPayments.previous).toBe(
						comparisonReport.settledPaymentCount,
					);
					expect(selectedReport.paymentCount).toBe(3);
					expect(result.metrics.netCollected.currentRwf).toBe('28000');
					expect(result.metrics.netCollected.previousRwf).toBe('5000');
					expect(result.metrics.newMembers).toMatchObject({ current: 0, previous: 2 });
					expect(result.metrics.activeSubscribers).toMatchObject({ current: 2, previous: 1 });
					expect(result.planTotals.reduce((sum, row) => sum + BigInt(row.grossRwf), 0n)).toBe(
						30000n,
					);
					expect(result.methodTotals.reduce((sum, row) => sum + BigInt(row.grossRwf), 0n)).toBe(
						30000n,
					);
					expect(result.revenueSeries.reduce((sum, row) => sum + BigInt(row.netRwf), 0n)).toBe(
						28000n,
					);
					expect(result.revenueSeries).toHaveLength(10);
					expect(result.planTotals).toHaveLength(2);
					expect(result.methodTotals).toHaveLength(2);
					assertionsCompleted = true;
					throw rollback;
				},
				{ maxWait: 30_000, timeout: 120_000 },
			);
		} catch (error: unknown) {
			if (error !== rollback) throw error;
		}
		expect(assertionsCompleted).toBe(true);
	});

	// Concurrent transactions require committed fixtures. Only the one-run CI container may
	// retain immutable payment history until the entire disposable volume is destroyed.
	if (process.env.GYM_EPHEMERAL_LEDGER === '1') {
		it('isolates owner reminder pages and runs delivery and suppression with distinct restricted logins', async () => {
			const url = new URL(process.env.TEST_DATABASE_URL ?? '');
			const marker = process.env.TEST_DATABASE_MARKER;
			if (!verified || !marker || url.hostname !== '127.0.0.1' || url.search)
				throw new Error('Verified loopback required.');
			const ids = fixtureIds();
			const {
				gymId,
				otherGymId,
				subscriptionIds: [first, second, foreign],
			} = ids;
			const now = new Date();
			await prisma.$transaction((tx) => seedFixture(tx, ids, true, now));
			await prisma.organizationFeatureEntitlement.create({
				data: {
					organizationId: gymId,
					featureKey: ORGANIZATION_ENTITLEMENT.remindersSend,
					enabled: true,
				},
			});
			const activity = new OwnerReminderActivityService(new TenantTransactionService(prisma));
			const page = await activity.upcoming(gymId, { limit: 1 }, now);
			expect(page.nextCursor).toBe(first);
			expect(
				(await activity.upcoming(gymId, { limit: 1, cursor: first }, now)).items.map(
					(item) => item.subscriptionId,
				),
			).toEqual([second]);
			await expect(
				activity.upcoming(gymId, { limit: 1, cursor: foreign }, now),
			).rejects.toMatchObject({ status: 404 });
			const input = {
				subject: 'Membership reminder',
				body: 'Your fictional membership expires soon.',
			};
			await expect(activity.queueManual(otherGymId, first, input, now)).rejects.toMatchObject({
				status: 404,
			});
			await activity.queueManual(gymId, first, input, now);
			const send = jest
				.fn<ResendMemberReminderEmailService['send']>()
				.mockResolvedValue({ kind: 'accepted', messageId: randomUUID() });
			const get = jest
				.fn<ResendMemberReminderStatusService['get']>()
				.mockResolvedValue({ kind: 'bounced' });
			async function workers(client: PrismaService) {
				return Test.createTestingModule({
					providers: [
						MemberReminderDeliveryService,
						MemberReminderReconcilerService,
						TenantTransactionService,
						{ provide: PrismaService, useValue: client },
						{ provide: ResendMemberReminderEmailService, useValue: { send } },
						{ provide: ResendMemberReminderStatusService, useValue: { get } },
					],
				}).compile();
			}
			const http = await workers(prisma);
			await expect(http.get(MemberReminderDeliveryService).runOnce(now)).rejects.toThrow(
				'not ready',
			);
			expect(send).not.toHaveBeenCalled();
			for (const [role, password] of [
				['gym_reminder_sender', process.env.GYM_TEST_SENDER_PASSWORD],
				['gym_reminder_reconciler', process.env.GYM_TEST_RECONCILER_PASSWORD],
			] as const) {
				if (!password) throw new Error('Missing test worker credential.');
				url.username = role;
				url.password = password;
				const client = new PrismaService({
					databaseUrl: url.href,
					poolMax: 1,
					connectionTimeoutMilliseconds: 30000,
				});
				try {
					const [target] = await client.$queryRaw<
						{ ok: boolean }[]
					>`SELECT pg_catalog.shobj_description(oid,'pg_database') = ${'nexcode-gym:disposable-integration-test:' + marker} AS ok FROM pg_database WHERE datname=current_database()`;
					if (!target?.ok) throw new Error('Unverified worker database.');
					const moduleRef = await workers(client);
					if (role === 'gym_reminder_sender') {
						await expect(
							moduleRef.get(MemberReminderReconcilerService).runOnce(now),
						).rejects.toThrow('not ready');
						expect(await moduleRef.get(MemberReminderDeliveryService).runOnce(now)).toMatchObject({
							claimed: 1,
							accepted: 1,
						});
						expect(send).toHaveBeenCalledTimes(1);
					} else {
						expect(
							await moduleRef
								.get(MemberReminderReconcilerService)
								.runOnce(new Date(Date.now() + 360000)),
						).toMatchObject({ checked: 1, bounced: 1 });
						expect(get).toHaveBeenCalledTimes(1);
					}
				} finally {
					await client.$disconnect();
				}
			}
			expect((await activity.list(otherGymId, { limit: 10 })).items).toEqual([]);
			expect(
				(
					await new TenantTransactionService(prisma).run({ organizationId: gymId }, (tx) =>
						tx.organizationMember.findFirstOrThrow({
							where: { organizationId: gymId, id: ids.memberIds[0] },
						}),
					)
				).reminderEmailSuppressedAt,
			).toBeInstanceOf(Date);
		});

		it('recovers a committed registration after response loss and rejects altered retries', async () => {
			if (!verified || new URL(process.env.TEST_DATABASE_URL ?? '').hostname !== '127.0.0.1') {
				throw new Error('A verified loopback test database is required.');
			}
			const ids = fixtureIds();
			await prisma.$transaction((tx) => seedFixture(tx, ids, true));
			const context = {
				organizationId: ids.gymId,
				actorUserId: ids.actorId,
				requestId: randomUUID(),
			};
			const key = randomUUID();
			const input = {
				memberId: ids.memberIds[0],
				subscription: {
					membershipPlanId: ids.planIds[0],
					startDate: '2030-01-01',
					periodUnit: RegistrationUnit.MONTHS,
					periodCount: 1,
				},
				method: OrganizationPaymentMethod.CASH,
				occurredAt: new Date().toISOString(),
			};
			const tenants = new TenantTransactionService(prisma);
			const original = new OwnerPaymentsService(tenants);
			expect(await original.registrationStatus(context, key)).toEqual({ payment: null });
			await original.registerPayment(context, input, key);

			// The caller lost the response. A new instance knows only the session and reference.
			const payments = new OwnerPaymentsService(new TenantTransactionService(prisma));
			const { payment } = await payments.registrationStatus(context, key);
			expect(payment?.receiptNumber).toBeTruthy();
			expect(await payments.registerPayment(context, input, key)).toEqual(payment);
			await expect(
				payments.registerPayment(context, { ...input, note: 'Changed' }, key),
			).rejects.toMatchObject({ status: 409 });
			for (const other of [
				{ ...context, organizationId: ids.otherGymId },
				{ ...context, actorUserId: randomUUID() },
			]) {
				expect(await payments.registrationStatus(other, key)).toEqual({ payment: null });
			}
			await expect(
				payments.registerPayment({ ...context, actorUserId: randomUUID() }, input, key),
			).rejects.toMatchObject({ status: 409 });
			await tenants.run(context, async (tx) => {
				const where = { organizationId: ids.gymId, idempotencyKey: key };
				expect(await tx.organizationMemberSubscription.count({ where })).toBe(1);
				expect(await tx.organizationPayment.count({ where })).toBe(1);
				expect(await tx.organizationPaymentAuditEvent.count({ where })).toBe(1);
			});
		});

		it('returns one payment for concurrent retries and denies a different gym', async () => {
			if (!verified || new URL(process.env.TEST_DATABASE_URL ?? '').hostname !== '127.0.0.1') {
				throw new Error('A verified loopback test database is required.');
			}
			const ids = fixtureIds();
			const { gymId, otherGymId, actorId, memberIds, subscriptionIds } = ids;
			const context = { organizationId: gymId, actorUserId: actorId, requestId: randomUUID() };
			await prisma.$transaction((transaction) => seedFixture(transaction, ids, true));
			const payments = new OwnerPaymentsService(new TenantTransactionService(prisma));
			const key = randomUUID();
			const input = {
				memberId: memberIds[0],
				subscriptionId: subscriptionIds[0],
				method: OrganizationPaymentMethod.CASH,
				amount: 10000,
				occurredAt: new Date(Date.now() - 1000).toISOString(),
			};
			const [first, second] = await Promise.all([
				payments.create(context, input, key),
				payments.create({ ...context, requestId: randomUUID() }, input, key),
			]);
			expect(second.id).toBe(first.id);
			expect(second.receiptNumber).toBe(first.receiptNumber);
			const where = { organizationId: gymId, idempotencyKey: key };
			const tenants = new TenantTransactionService(prisma);
			const platform = new PlatformOrganizationsService(prisma);
			expect(await platform.get(otherGymId)).toMatchObject({ id: otherGymId });
			expect(await prisma.organizationPayment.count({ where })).toBe(0);
			expect(await prisma.organizationPaymentAuditEvent.count({ where })).toBe(0);
			await tenants.run({ organizationId: otherGymId }, async (tx) => {
				expect(await tx.organizationPayment.count({ where })).toBe(0);
				expect(await tx.organizationPaymentAuditEvent.count({ where })).toBe(0);
				expect(
					await tx.organizationPaymentAllocation.count({ where: { paymentId: first.id } }),
				).toBe(0);
				expect(
					await tx.organizationMemberSubscription.count({ where: { id: subscriptionIds[0] } }),
				).toBe(0);
			});
			await tenants.run(context, async (tx) => {
				expect(await tx.organizationPayment.count({ where })).toBe(1);
				expect(await tx.organizationPaymentAuditEvent.count({ where })).toBe(1);
				expect(
					await tx.organizationPaymentAllocation.count({ where: { paymentId: first.id } }),
				).toBe(1);
			});
			await expect(payments.create(context, { ...input, amount: 1 }, key)).rejects.toMatchObject({
				status: 409,
			});
			const other = { ...context, organizationId: otherGymId };
			await expect(payments.get(other, first.id)).rejects.toMatchObject({ status: 404 });
			await expect(payments.create(other, input, key)).rejects.toMatchObject({ status: 404 });
		});
	}

	async function seedFixture(
		transaction: Prisma.TransactionClient,
		ids: ReturnType<typeof fixtureIds>,
		subscriptionsOnly = false,
		reminderDate?: Date,
	): Promise<void> {
		const { gymId, otherGymId, actorId, memberIds, planIds, subscriptionIds } = ids;
		const september = new Date('2026-09-25T08:00:00Z');
		const october = new Date('2026-10-02T08:00:00Z');
		await transaction.organization.createMany({
			data: [gymId, otherGymId].map((id) => ({
				id,
				name: 'Fictional Dashboard Test Gym',
				slug: `dashboard-test-${id}`,
				status: OrganizationStatus.ACTIVE,
				activatedAt: september,
				createdAt: september,
				updatedAt: september,
			})),
		});
		await transaction.user.create({
			data: { id: actorId, email: `${actorId}@example.invalid`, displayName: 'Test Operator' },
		});
		await transaction.organizationMembershipPlan.createMany({
			data: [
				{
					id: planIds[0],
					organizationId: gymId,
					name: 'Bronze',
					normalizedName: 'bronze',
					priceRwf: 10000n,
				},
				{
					id: planIds[1],
					organizationId: gymId,
					name: 'Gold',
					normalizedName: 'gold',
					priceRwf: 20000n,
				},
				{
					id: planIds[2],
					organizationId: otherGymId,
					name: 'Other',
					normalizedName: 'other',
					priceRwf: 900000n,
				},
			].map((plan) => ({
				...plan,
				createdAt: september,
				updatedAt: september,
			})),
		});
		// Complete deferred ledger checks before changing the transaction-local gym.
		for (const scope of [otherGymId, gymId]) {
			await transaction.$queryRaw`SELECT set_config('app.current_organization_id', ${scope}, true)`;
			await transaction.organizationMember.createMany({
				data: [
					{
						id: memberIds[0],
						organizationId: gymId,
						name: 'Member One',
						email: `${memberIds[0]}@example.invalid`,
						normalizedName: 'member one',
						phoneNumber: '+250700000101',
						joinedOn: null,
						createdAt: september,
						updatedAt: september,
					},
					{
						id: memberIds[1],
						organizationId: gymId,
						name: 'Member Two',
						normalizedName: 'member two',
						phoneNumber: '+250700000102',
						joinedOn: new Date('2026-09-28T00:00:00.000Z'),
						createdAt: october,
						updatedAt: october,
					},
					{
						id: memberIds[2],
						organizationId: otherGymId,
						name: 'Other Member',
						normalizedName: 'other member',
						phoneNumber: '+250700000103',
						createdAt: october,
						updatedAt: october,
					},
				].filter((row) => row.organizationId === scope),
			});
			await transaction.organizationMemberSubscription.createMany({
				data: [
					{
						id: subscriptionIds[0],
						memberId: memberIds[0],
						membershipPlanId: planIds[0],
						planName: 'Bronze',
						priceRwf: 10000n,
						startDate: new Date('2026-09-25'),
						endDate: new Date('2026-10-24'),
						createdAt: september,
						updatedAt: september,
					},
					{
						id: subscriptionIds[1],
						memberId: memberIds[1],
						membershipPlanId: planIds[1],
						planName: 'Gold',
						priceRwf: 20000n,
						startDate: new Date('2026-10-02'),
						endDate: new Date('2026-11-01'),
						createdAt: october,
						updatedAt: october,
					},
					{
						id: subscriptionIds[2],
						memberId: memberIds[2],
						membershipPlanId: planIds[2],
						planName: 'Other',
						priceRwf: 900000n,
						startDate: new Date('2026-10-02'),
						endDate: new Date('2026-11-01'),
						createdAt: october,
						updatedAt: october,
					},
				]
					.map((subscription, index) => ({
						...subscription,
						...(reminderDate && {
							startDate: new Date(reminderDate.getTime() - 86400000),
							endDate: new Date(reminderDate.getTime() + (index === 0 ? 3 : 10) * 86400000),
						}),
						organizationId: index === 2 ? otherGymId : gymId,
						periodUnit: reminderDate ? MemberPeriodUnit.DAYS : MemberPeriodUnit.MONTHS,
						periodCount: reminderDate ? (index === 0 ? 5 : 12) : 1,
						idempotencyKey: randomUUID(),
						requestFingerprint: 'a'.repeat(64),
						createdByUserId: actorId,
					}))
					.filter((row) => row.organizationId === scope),
			});
			if (subscriptionsOnly) continue;
			const payments = [
				{
					id: paymentIds[0],
					organizationId: gymId,
					memberId: memberIds[0],
					amountRwf: 5000n,
					method: OrganizationPaymentMethod.CASH,
					status: OrganizationPaymentStatus.CONFIRMED,
					occurredAt: new Date('2026-09-28T08:00:00Z'),
				},
				{
					id: paymentIds[1],
					organizationId: gymId,
					memberId: memberIds[0],
					amountRwf: 10000n,
					method: OrganizationPaymentMethod.CASH,
					status: OrganizationPaymentStatus.PARTIALLY_REFUNDED,
					occurredAt: new Date('2026-10-03T08:00:00Z'),
				},
				{
					id: paymentIds[2],
					organizationId: gymId,
					memberId: memberIds[1],
					amountRwf: 20000n,
					method: OrganizationPaymentMethod.MOBILE_MONEY,
					status: OrganizationPaymentStatus.CONFIRMED,
					occurredAt: new Date('2026-10-04T08:00:00Z'),
				},
				{
					id: paymentIds[3],
					organizationId: otherGymId,
					memberId: memberIds[2],
					amountRwf: 900000n,
					method: OrganizationPaymentMethod.CASH,
					status: OrganizationPaymentStatus.CONFIRMED,
					occurredAt: new Date('2026-10-05T08:00:00Z'),
				},
				{
					id: paymentIds[4],
					organizationId: gymId,
					memberId: memberIds[1],
					amountRwf: 7000n,
					method: OrganizationPaymentMethod.CASH,
					status: OrganizationPaymentStatus.PENDING,
					occurredAt: new Date('2026-10-06T08:00:00Z'),
				},
			] as const;
			await transaction.organizationPayment.createMany({
				data: payments
					.map((payment) => ({
						...payment,
						receiptNumber:
							`PAY-${payment.occurredAt.toISOString().slice(0, 10).replaceAll('-', '')}` +
							`-${payment.id.slice(0, 8).toUpperCase()}`,
						providerReference:
							payment.method === OrganizationPaymentMethod.CASH ? null : payment.id,
						confirmedAt:
							payment.status === OrganizationPaymentStatus.PENDING ? null : payment.occurredAt,
						createdAt: payment.occurredAt,
						updatedAt: payment.occurredAt,
						idempotencyKey: randomUUID(),
						requestFingerprint: 'b'.repeat(64),
						recordedByUserId: actorId,
					}))
					.filter((row) => row.organizationId === scope),
			});
			await transaction.organizationPaymentAllocation.createMany({
				data: [
					{
						id: allocationIds[0],
						paymentId: paymentIds[0],
						memberId: memberIds[0],
						memberSubscriptionId: subscriptionIds[0],
						amountRwf: 5000n,
					},
					{
						id: allocationIds[1],
						paymentId: paymentIds[1],
						memberId: memberIds[0],
						memberSubscriptionId: subscriptionIds[0],
						amountRwf: 10000n,
					},
					{
						id: allocationIds[2],
						paymentId: paymentIds[2],
						memberId: memberIds[1],
						memberSubscriptionId: subscriptionIds[1],
						amountRwf: 20000n,
					},
					{
						id: allocationIds[3],
						paymentId: paymentIds[3],
						memberId: memberIds[2],
						memberSubscriptionId: subscriptionIds[2],
						amountRwf: 900000n,
					},
					{
						id: allocationIds[4],
						paymentId: paymentIds[4],
						memberId: memberIds[1],
						memberSubscriptionId: subscriptionIds[1],
						amountRwf: 7000n,
					},
				]
					.map((allocation, index) => ({
						...allocation,
						organizationId: index === 3 ? otherGymId : gymId,
					}))
					.filter((row) => row.organizationId === scope),
			});
			if (scope === otherGymId) {
				await transaction.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
				await transaction.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
				continue;
			}
			await transaction.organizationPaymentRefund.create({
				data: {
					id: refundId,
					organizationId: gymId,
					paymentId: paymentIds[1],
					memberId: memberIds[0],
					amountRwf: 2000n,
					status: OrganizationPaymentRefundStatus.CONFIRMED,
					reason: 'Fictional test adjustment',
					idempotencyKey: randomUUID(),
					requestFingerprint: 'c'.repeat(64),
					requestedByUserId: actorId,
					confirmedAt: new Date('2026-10-06T08:00:00Z'),
					createdAt: new Date('2026-10-06T08:00:00Z'),
					updatedAt: new Date('2026-10-06T08:00:00Z'),
				},
			});
		}
	}
});
