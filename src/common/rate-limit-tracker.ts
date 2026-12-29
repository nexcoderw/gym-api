import { createHmac } from 'node:crypto';

import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { parse } from 'cookie';
import type { Request } from 'express';

import type { EnvironmentVariables } from '../config/environment.types.js';
import {
	LOCAL_OWNER_SESSION_COOKIE,
	OWNER_SESSION_COOKIE,
} from '../modules/owner/auth/owner-auth.constants.js';
import {
	LOCAL_PLATFORM_SESSION_COOKIE,
	PLATFORM_SESSION_COOKIE,
} from '../modules/platform/auth/platform-auth.constants.js';

/** Select only the credential consumed by this operation. This does not authenticate the caller. */
function subject(request: Request, controller: string, method: string, cookie: string): string {
	const body: unknown = request.body;
	const fields: Record<string, unknown> =
		body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
	let value: unknown;
	switch (`${controller}.${method}`) {
		case 'PlatformAuthController.login':
		case 'OwnerAuthController.login':
			value = fields.email;
			if (typeof value === 'string' && value.length <= 254) {
				return `email:${value.trim().toLowerCase()}`;
			}
			break;
		case 'OwnerInvitationPreviewController.preview':
			value = fields.token;
			break;
		case 'OwnerEnrollmentController.start':
			value = fields.invitationToken;
			break;
		case 'OwnerEnrollmentController.register':
		case 'OwnerEnrollmentController.verify':
		case 'OwnerEnrollmentController.accept':
		case 'PlatformAuthController.sendEmailOtp':
		case 'OwnerAuthController.verifyMfa':
		case 'PlatformAuthController.verifyMfa':
			value = fields.challengeToken;
			break;
		default:
			value = parse(request.headers.cookie ?? '')[cookie];
	}
	if (typeof value === 'string' && value.length >= 32 && value.length <= 512) {
		return `credential:${value}`;
	}
	// Anonymous traffic has no account identity. Network quotas run at the client-facing ingress.
	return `peer:${request.socket.remoteAddress ?? 'unknown'}`;
}

export function operationTracker(config: ConfigService<EnvironmentVariables, true>) {
	const ownerCookie = config.get('OWNER_AUTH_COOKIE_SECURE', { infer: true })
		? OWNER_SESSION_COOKIE
		: LOCAL_OWNER_SESSION_COOKIE;
	const platformCookie = config.get('PLATFORM_AUTH_COOKIE_SECURE', { infer: true })
		? PLATFORM_SESSION_COOKIE
		: LOCAL_PLATFORM_SESSION_COOKIE;
	const pepper = Buffer.from(config.get('PLATFORM_AUTH_TOKEN_PEPPER', { infer: true }), 'base64');
	return (_request: Record<string, unknown>, context: ExecutionContext): string => {
		const controller = context.getClass().name;
		const request = context.switchToHttp().getRequest<Request>();
		const cookie = controller.startsWith('Owner') ? ownerCookie : platformCookie;
		const identity = subject(request, controller, context.getHandler().name, cookie);
		return createHmac('sha256', pepper).update('gym-operation-v1:').update(identity).digest('hex');
	};
}
