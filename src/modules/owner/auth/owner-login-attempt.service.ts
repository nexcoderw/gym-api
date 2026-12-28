import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../../../config/environment.types.js';
import { RateLimitStorage } from '../../../infrastructure/rate-limit/rate-limit-storage.service.js';
import { OwnerTokenService } from './owner-token.service.js';

@Injectable()
export class OwnerLoginAttemptService {
	constructor(
		private readonly config: ConfigService<EnvironmentVariables, true>,
		private readonly tokens: OwnerTokenService,
		private readonly storage: RateLimitStorage,
	) {}

	reserve(email: string): Promise<() => Promise<void>> {
		const account = email.trim().toLowerCase();
		return this.storage.reserveLogin(
			this.tokens.rateLimitDigest(`gym-owner-login-v1:${account}`),
			this.config.get('OWNER_AUTH_LOGIN_ATTEMPT_WINDOW_MS', { infer: true }),
			this.config.get('OWNER_AUTH_LOGIN_ATTEMPT_LIMIT', { infer: true }),
			'OWNER_LOGIN_RATE_LIMITED',
		);
	}
}
