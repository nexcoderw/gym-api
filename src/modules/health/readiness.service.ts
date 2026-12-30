import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '@nexcoderw/gym-db';

@Injectable()
export class ReadinessService {
	private pending?: Promise<boolean>;

	constructor(private readonly prisma: PrismaService) {}

	async check(): Promise<{ status: 'ready' }> {
		// Keep a slow query shared even if an individual HTTP caller has timed out.
		this.pending ??= this.probe().finally(() => {
			this.pending = undefined;
		});
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<false>((resolve) => {
			timer = setTimeout(() => {
				resolve(false);
			}, 1_500);
		});
		try {
			if (await Promise.race([this.pending, deadline])) return { status: 'ready' };
		} finally {
			clearTimeout(timer);
		}
		throw new ServiceUnavailableException({ code: 'SERVICE_NOT_READY' });
	}

	private async probe(): Promise<boolean> {
		try {
			// Resolve required columns with the runtime role without fetching tenant records.
			// The ledger also depends on a valid, unique retry index and member protections.
			const rows = await this.prisma.$queryRaw<{ compatible: boolean }[]>`
				SELECT (
					SELECT count(*) = 6 AND bool_and(
						c.relrowsecurity AND c.relforcerowsecurity
						AND pg_catalog.row_security_active(c.oid)
						AND c.relowner <> current_user::regrole
						AND (
							SELECT count(*) = 1 AND bool_and(
								p.polname = 'tenant_organization' AND p.polcmd = '*'
								AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL
							)
							FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid
						)
					)
					FROM pg_catalog.pg_class c
					WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN (
						'organization_members', 'organization_member_subscriptions', 'organization_payments',
						'organization_payment_allocations', 'organization_payment_refunds',
						'organization_payment_audit_events'
					)
				) AND EXISTS (
					SELECT 1 FROM pg_catalog.pg_index
					WHERE indexrelid = 'public.organization_payments_org_idempotency_key'::regclass
						AND indrelid = 'public.organization_payments'::regclass
						AND indisvalid AND indisunique AND indpred IS NULL AND indnkeyatts = 2
						AND pg_get_indexdef(indexrelid, 1, true) = 'organization_id'
						AND pg_get_indexdef(indexrelid, 2, true) = 'idempotency_key'
				) AND EXISTS (
					SELECT 1 FROM pg_catalog.pg_constraint
					WHERE conrelid = 'public.organization_members'::regclass
						AND conname = 'organization_members_synthetic_protection_check' AND convalidated
				) AND NOT EXISTS (
					SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(privilege)
					WHERE NOT has_table_privilege(current_user, 'public.rate_limit_windows', p.privilege)
				) AND NOT EXISTS (
					SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(privilege)
					WHERE NOT has_table_privilege(current_user, 'public.owner_mfa_challenges', p.privilege)
						OR (p.privilege <> 'DELETE' AND NOT has_table_privilege(
							current_user, 'public.owner_mfa_credentials', p.privilege))
				) AS compatible
				WHERE NOT EXISTS (
					SELECT m.gender, m.joined_on, m.reminder_sms_suppression_reason,
						p.idempotency_key, p.amount_rwf, s.cancelled_at, o.id, a.id, w.bucket, w.hits, w.expires_at
					FROM public.organization_members m, public.organization_payments p,
						public.organization_member_subscriptions s, public.owner_sessions o,
						public.platform_admin_sessions a, public.rate_limit_windows w
					WHERE false
				)
			`;
			return rows[0]?.compatible === true;
		} catch {
			return false;
		}
	}
}
