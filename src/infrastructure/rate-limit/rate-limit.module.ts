import { Module } from '@nestjs/common';

import { RateLimitStorage } from './rate-limit-storage.service.js';

@Module({
	providers: [RateLimitStorage],
	exports: [RateLimitStorage],
})
export class RateLimitModule {}
