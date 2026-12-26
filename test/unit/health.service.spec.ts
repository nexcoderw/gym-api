import { jest } from '@jest/globals';
import type { PrismaService } from '@nexcoderw/gym-db';

import { HealthService } from '../../src/modules/health/health.service.js';
import { ReadinessService } from '../../src/modules/health/readiness.service.js';

describe('HealthService', () => {
	it('bounds readiness and shares a stalled check without blocking liveness', async () => {
		jest.useFakeTimers();
		try {
			const query = jest.fn(() => new Promise<never>(() => undefined));
			const service = new ReadinessService({ $queryRaw: query } as unknown as PrismaService);
			const pending = Promise.all([
				expect(service.check()).rejects.toMatchObject({ status: 503 }),
				expect(service.check()).rejects.toMatchObject({ status: 503 }),
			]);
			expect(new HealthService().getLiveness().status).toBe('ok');
			await jest.advanceTimersByTimeAsync(1500);
			await pending;
			expect(query).toHaveBeenCalledTimes(1);
		} finally {
			jest.useRealTimers();
		}
	});

	it('reports process liveness without claiming dependency readiness', () => {
		const result = new HealthService().getLiveness();

		expect(result.status).toBe('ok');
		expect(result.service).toBe('nexcode-gym-api');
		expect(result.version).toBe('0.1.0');
		expect(typeof result.timestamp).toBe('string');
		expect(typeof result.uptimeSeconds).toBe('number');
		expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
	});
});
