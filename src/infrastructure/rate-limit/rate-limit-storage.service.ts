import {
	HttpException,
	HttpStatus,
	Injectable,
	Logger,
	ServiceUnavailableException,
	type OnModuleDestroy,
} from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { PrismaService } from '@nexcoderw/gym-db';

interface WindowRecord {
	readonly hits: number;
	readonly expiresAt: Date;
	readonly remaining: number;
}

@Injectable()
export class RateLimitStorage implements ThrottlerStorage, OnModuleDestroy {
	private readonly logger = new Logger(RateLimitStorage.name);
	private cleanup?: NodeJS.Timeout;
	private stopped = false;

	constructor(private readonly prisma: PrismaService) {}

	async increment(
		key: string,
		ttl: number,
		limit: number,
	): ReturnType<ThrottlerStorage['increment']> {
		const window = await this.consume(key, ttl, limit);
		const isBlocked = window.hits > limit;
		return {
			totalHits: window.hits,
			timeToExpire: window.remaining,
			isBlocked,
			timeToBlockExpire: isBlocked ? window.remaining : 0,
		};
	}

	/** Reserve before password verification so simultaneous requests cannot all pass a pre-check. */
	async reserveLogin(
		bucket: string,
		ttl: number,
		limit: number,
		code: string,
	): Promise<() => Promise<void>> {
		const window = await this.consume(bucket, ttl, limit);
		if (window.hits > limit) {
			throw new HttpException(
				{ code, message: 'Too many authentication attempts. Try again later.' },
				HttpStatus.TOO_MANY_REQUESTS,
			);
		}
		return async () => {
			try {
				// A late success must not erase a newer attempt or a replacement window.
				await this.prisma.$executeRaw`
					DELETE FROM public.rate_limit_windows
					WHERE bucket = ${bucket} AND hits = ${window.hits} AND expires_at = ${window.expiresAt}
				`;
			} catch {
				// The session/challenge already exists. Leave the reservation to expire.
				this.logger.warn('rate_limit_reset_failed');
			}
		};
	}

	private async consume(bucket: string, ttl: number, limit: number): Promise<WindowRecord> {
		try {
			// PostgreSQL serializes competing writes to this key. Rejections never extend expiry.
			const [window] = await this.prisma.$queryRaw<WindowRecord[]>`
				INSERT INTO public.rate_limit_windows AS w (bucket, hits, expires_at)
				VALUES (${bucket}, 1, clock_timestamp() + ${ttl} * interval '1 millisecond')
				ON CONFLICT (bucket) DO UPDATE SET
					hits = CASE WHEN w.expires_at <= statement_timestamp() THEN 1
						ELSE LEAST(w.hits + 1, ${limit}::int + 1) END,
					expires_at = CASE WHEN w.expires_at <= statement_timestamp()
						THEN EXCLUDED.expires_at ELSE w.expires_at END
				RETURNING hits, expires_at AS "expiresAt",
					GREATEST(1, ceil(extract(epoch FROM expires_at - clock_timestamp())))::int AS remaining
			`;
			if (
				!window ||
				!Number.isSafeInteger(window.hits) ||
				window.hits < 1 ||
				!Number.isSafeInteger(window.remaining) ||
				window.remaining < 1 ||
				!(window.expiresAt instanceof Date)
			) {
				throw new Error('Invalid rate limit window.');
			}
			this.scheduleCleanup(30_000);
			return window;
		} catch {
			throw new ServiceUnavailableException({ code: 'RATE_LIMIT_UNAVAILABLE' });
		}
	}

	private scheduleCleanup(delay: number): void {
		if (!this.stopped) {
			this.cleanup ??= setTimeout(() => void this.prune(), delay).unref();
		}
	}

	private async prune(): Promise<void> {
		let removed = 0;
		try {
			removed = await this.prisma.$executeRaw`
				DELETE FROM public.rate_limit_windows WHERE bucket IN (
					SELECT bucket FROM public.rate_limit_windows
					WHERE expires_at <= statement_timestamp()
					ORDER BY expires_at LIMIT 2000 FOR UPDATE SKIP LOCKED
				)
			`;
		} catch {
			this.logger.warn('rate_limit_cleanup_failed');
		} finally {
			this.cleanup = undefined;
			if (removed === 2000) this.scheduleCleanup(1000);
		}
	}

	onModuleDestroy(): void {
		this.stopped = true;
		clearTimeout(this.cleanup);
	}
}
