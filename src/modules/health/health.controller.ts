import { Controller, Get, Header } from '@nestjs/common';
import {
	ApiOkResponse,
	ApiOperation,
	ApiServiceUnavailableResponse,
	ApiTags,
	ApiTooManyRequestsResponse,
} from '@nestjs/swagger';

import { ApiErrorResponseDto } from '../../common/dto/api-error-response.dto.js';
import { LivenessResponseDto } from './dto/liveness-response.dto.js';
import { HealthService } from './health.service.js';
import { ReadinessService } from './readiness.service.js';

@ApiTags('Health')
@Controller('health')
export class HealthController {
	constructor(
		private readonly healthService: HealthService,
		private readonly readiness: ReadinessService,
	) {}

	@Get('ready')
	@Header('Cache-Control', 'no-store')
	@ApiOperation({
		summary: 'Check API readiness',
		description: 'Public deployment probe for database connectivity and required schema features.',
	})
	@ApiOkResponse({
		schema: {
			type: 'object',
			required: ['status'],
			properties: { status: { type: 'string', enum: ['ready'] } },
		},
	})
	@ApiServiceUnavailableResponse({ type: ApiErrorResponseDto })
	@ApiTooManyRequestsResponse({ type: ApiErrorResponseDto })
	getReadiness(): Promise<{ status: 'ready' }> {
		return this.readiness.check();
	}

	@Get('live')
	@ApiOperation({
		summary: 'Check process liveness',
		description:
			'Confirms that the API process can serve HTTP. It does not assert database readiness.',
	})
	@ApiOkResponse({ description: 'The API process is alive.', type: LivenessResponseDto })
	@ApiTooManyRequestsResponse({
		description: 'The caller exceeded the request limit.',
		type: ApiErrorResponseDto,
	})
	getLiveness(): LivenessResponseDto {
		return this.healthService.getLiveness();
	}
}
