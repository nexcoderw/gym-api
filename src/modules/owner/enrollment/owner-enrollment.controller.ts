import {
	Body,
	Controller,
	Header,
	HttpCode,
	HttpStatus,
	Post,
	Req,
	UnauthorizedException,
	UseGuards,
} from '@nestjs/common';
import {
	ApiBadRequestResponse,
	ApiConflictResponse,
	ApiCookieAuth,
	ApiCreatedResponse,
	ApiForbiddenResponse,
	ApiOkResponse,
	ApiOperation,
	ApiServiceUnavailableResponse,
	ApiTags,
	ApiTooManyRequestsResponse,
	ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { ApiErrorResponseDto } from '../../../common/dto/api-error-response.dto.js';
import { OwnerChallengeDto } from '../auth/dto/owner-mfa.dto.js';
import { OWNER_AUTH_ERROR } from '../auth/owner-auth.constants.js';

import { RequireOwnerCsrf } from '../auth/owner-csrf.decorator.js';
import { OwnerOriginCsrfGuard } from '../auth/owner-origin-csrf.guard.js';
import type { OwnerRequest } from '../auth/owner-request.js';

import {
	AcceptOwnerInvitationDto,
	RegisterInvitedOwnerDto,
	StartOwnerEnrollmentDto,
	VerifyExistingOwnerDto,
} from './dto/owner-enrollment.dto.js';
import {
	OwnerEnrollmentChallengeResponseDto,
	OwnerInvitationAcceptedResponseDto,
} from './dto/owner-enrollment-response.dto.js';
import { OwnerAcceptanceService } from './owner-acceptance.service.js';
import { OwnerEnrollmentService } from './owner-enrollment.service.js';
import { OwnerEnrollmentSessionGuard } from './owner-enrollment-session.guard.js';

@ApiTags('Owner enrollment')
@Controller()
export class OwnerEnrollmentController {
	constructor(
		private readonly enrollment: OwnerEnrollmentService,
		private readonly acceptance: OwnerAcceptanceService,
	) {}

	@Post('owner-enrollment/challenges')
	@HttpCode(HttpStatus.OK)
	@Header('Cache-Control', 'no-store')
	@Throttle({ default: { limit: 10, ttl: 60_000 } })
	@UseGuards(OwnerOriginCsrfGuard)
	@ApiOperation({
		summary: 'Start invitation-bound owner enrollment',
		description:
			'Validates the delivered invitation and creates one short-lived, purpose-scoped proof. Account existence is never exposed by public preview.',
	})
	@ApiOkResponse({ type: OwnerEnrollmentChallengeResponseDto })
	@ApiBadRequestResponse({ type: ApiErrorResponseDto })
	@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
	@ApiForbiddenResponse({ type: ApiErrorResponseDto })
	@ApiTooManyRequestsResponse({ type: ApiErrorResponseDto })
	@ApiServiceUnavailableResponse({ type: ApiErrorResponseDto })
	start(
		@Body() input: StartOwnerEnrollmentDto,
		@Req() request: OwnerRequest,
	): Promise<OwnerEnrollmentChallengeResponseDto> {
		return this.enrollment.start(input.invitationToken, undefined, request.ownerOrganizationSlug);
	}

	@Post('owner/auth/verify')
	@HttpCode(HttpStatus.OK)
	@Header('Cache-Control', 'no-store')
	@Throttle({ default: { limit: 10, ttl: 60_000 } })
	@UseGuards(OwnerOriginCsrfGuard)
	@ApiOperation({ summary: 'Authenticate the existing invitation recipient' })
	@ApiOkResponse({ type: OwnerChallengeDto })
	@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
	@ApiForbiddenResponse({ type: ApiErrorResponseDto })
	@ApiTooManyRequestsResponse({ type: ApiErrorResponseDto })
	@ApiServiceUnavailableResponse({ type: ApiErrorResponseDto })
	async verify(
		@Body() input: VerifyExistingOwnerDto,
		@Req() request: OwnerRequest,
	): Promise<OwnerChallengeDto> {
		return this.enrollment.verifyExisting(input, undefined, request.ownerOrganizationSlug);
	}

	@Post('owner-enrollment/registrations')
	@HttpCode(HttpStatus.CREATED)
	@Header('Cache-Control', 'no-store')
	@Throttle({ default: { limit: 5, ttl: 60_000 } })
	@UseGuards(OwnerOriginCsrfGuard)
	@ApiOperation({ summary: 'Create the invited owner identity after mailbox proof' })
	@ApiCreatedResponse({ type: OwnerChallengeDto })
	@ApiBadRequestResponse({ type: ApiErrorResponseDto })
	@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
	@ApiForbiddenResponse({ type: ApiErrorResponseDto })
	@ApiConflictResponse({ type: ApiErrorResponseDto })
	@ApiTooManyRequestsResponse({ type: ApiErrorResponseDto })
	@ApiServiceUnavailableResponse({ type: ApiErrorResponseDto })
	async register(
		@Body() input: RegisterInvitedOwnerDto,
		@Req() request: OwnerRequest,
	): Promise<OwnerChallengeDto> {
		return this.enrollment.register(input, undefined, request.ownerOrganizationSlug);
	}

	@Post('owner-enrollment/acceptances')
	@HttpCode(HttpStatus.OK)
	@Header('Cache-Control', 'no-store')
	@Throttle({ default: { limit: 10, ttl: 60_000 } })
	@UseGuards(OwnerOriginCsrfGuard, OwnerEnrollmentSessionGuard)
	@RequireOwnerCsrf()
	@ApiCookieAuth('owner-session')
	@ApiOperation({
		summary: 'Atomically accept a verified owner invitation',
		description:
			'Consumes the proof and invitation, activates the safe membership, assigns the exact system OWNER role, and records recipient audit evidence in one transaction.',
	})
	@ApiOkResponse({ type: OwnerInvitationAcceptedResponseDto })
	@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
	@ApiForbiddenResponse({ type: ApiErrorResponseDto })
	@ApiConflictResponse({ type: ApiErrorResponseDto })
	@ApiTooManyRequestsResponse({ type: ApiErrorResponseDto })
	@ApiServiceUnavailableResponse({ type: ApiErrorResponseDto })
	accept(
		@Body() input: AcceptOwnerInvitationDto,
		@Req() request: OwnerRequest,
	): Promise<OwnerInvitationAcceptedResponseDto> {
		const principal = request.ownerPrincipal;
		if (principal === undefined) throw new UnauthorizedException(OWNER_AUTH_ERROR.invalidSession);
		return this.acceptance.accept(
			principal,
			input.challengeToken,
			request.requestId,
			undefined,
			request.ownerOrganizationSlug,
		);
	}
}
