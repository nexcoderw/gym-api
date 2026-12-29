import {
	ForbiddenException,
	Injectable,
	type CanActivate,
	type ExecutionContext,
} from '@nestjs/common';

import type { OwnerRequest } from './owner-request.js';

@Injectable()
export class RecentOwnerMfaGuard implements CanActivate {
	canActivate(context: ExecutionContext): boolean {
		const principal = context.switchToHttp().getRequest<OwnerRequest>().ownerPrincipal;
		const age = Date.now() - (principal?.mfaVerifiedAt?.getTime() ?? Number.NaN);
		if (principal?.assurance !== 'AAL2' || !Number.isFinite(age) || age < 0 || age >= 300_000) {
			throw new ForbiddenException({
				code: 'OWNER_RECENT_MFA_REQUIRED',
				message: 'Sign in again to verify this action.',
			});
		}
		return true;
	}
}
