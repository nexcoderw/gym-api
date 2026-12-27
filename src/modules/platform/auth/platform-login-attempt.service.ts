import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../../../config/environment.types.js';
import { RateLimitStorage } from '../../../infrastructure/rate-limit/rate-limit-storage.service.js';
import { PlatformTokenService } from './platform-token.service.js';

@Injectable()
export class PlatformLoginAttemptService {
	constructor(
		private readonly config: ConfigService<EnvironmentVariables, true>,
		private readonly tokens: PlatformTokenService,
		private readonly storage: RateLimitStorage,
	) {}

	reserve(email: string): Promise<() => Promise<void>> {
		const account = email.trim().toLowerCase();
		return this.storage.reserveLogin(
			this.tokens.digest(`gym-platform-login-v1:${account}`),
			this.config.get('PLATFORM_AUTH_LOGIN_ATTEMPT_WINDOW_MS', { infer: true }),
			this.config.get('PLATFORM_AUTH_LOGIN_ATTEMPT_LIMIT', { infer: true }),
			'PLATFORM_LOGIN_RATE_LIMITED',
		);
	}
}
