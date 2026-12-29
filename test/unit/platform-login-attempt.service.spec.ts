import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaService } from '@nexcoderw/gym-db';

import { RateLimitStorage } from '../../src/infrastructure/rate-limit/rate-limit-storage.service.js';
import { OwnerLoginAttemptService } from '../../src/modules/owner/auth/owner-login-attempt.service.js';
import { OwnerTokenService } from '../../src/modules/owner/auth/owner-token.service.js';
import type { EnvironmentVariables } from '../../src/config/environment.types.js';
import { validateEnvironment } from '../../src/config/environment.validation.js';
import { PlatformLoginAttemptService } from '../../src/modules/platform/auth/platform-login-attempt.service.js';
import { PlatformTokenService } from '../../src/modules/platform/auth/platform-token.service.js';

describe('PlatformLoginAttemptService', () => {
	const configuration = new ConfigService<EnvironmentVariables, true>(
		validateEnvironment({
			NODE_ENV: 'test',
			PLATFORM_AUTH_LOGIN_ATTEMPT_LIMIT: 2,
			PLATFORM_AUTH_LOGIN_ATTEMPT_WINDOW_MS: 60_000,
		}),
	);

	const query = jest.fn<() => Promise<unknown>>();
	let storage: RateLimitStorage;

	beforeEach(async () => {
		query.mockReset();
		const module = await Test.createTestingModule({
			providers: [RateLimitStorage, { provide: PrismaService, useValue: { $queryRaw: query } }],
		}).compile();
		storage = module.get(RateLimitStorage);
	});

	afterEach(() => {
		storage.onModuleDestroy();
	});

	it('normalizes and separates account keys without storing email addresses', async () => {
		const reserve = jest.spyOn(storage, 'reserveLogin').mockResolvedValue(() => Promise.resolve());
		const platform = new PlatformLoginAttemptService(
			configuration,
			new PlatformTokenService(configuration),
			storage,
		);
		const owner = new OwnerLoginAttemptService(
			configuration,
			new OwnerTokenService(configuration),
			storage,
		);
		await platform.reserve(' ADMIN@example.com ');
		await platform.reserve('admin@example.com');
		await owner.reserve('admin@example.com');
		const keys = reserve.mock.calls.map(([key]) => key);
		expect(keys[0]).toMatch(/^[0-9a-f]{64}$/u);
		expect(keys[0]).toBe(keys[1]);
		expect(keys[0]).not.toBe(keys[2]);
	});

	it('fails closed on outages or missing rows and resumes after recovery', async () => {
		query
			.mockRejectedValueOnce(new Error('private detail'))
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ hits: 3, remaining: 42, expiresAt: new Date() }]);
		await expect(storage.increment('a', 60_000, 2)).rejects.toMatchObject({
			status: 503,
			response: { code: 'RATE_LIMIT_UNAVAILABLE' },
		});
		await expect(storage.reserveLogin('a', 60_000, 2, 'LIMIT')).rejects.toMatchObject({
			status: 503,
		});
		await expect(storage.reserveLogin('a', 60_000, 2, 'LIMIT')).rejects.toMatchObject({
			status: 429,
		});
	});
});
