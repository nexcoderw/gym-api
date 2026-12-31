import type { PrismaService } from '@nexcoderw/gym-db';

import { WORKER_DATABASE } from '../../../config/worker-database.js';

/** Check the effective database identity before any cross-gym discovery. */
export async function assertReminderDatabase(
	prisma: PrismaService,
	purpose: 'delivery' | 'reconciliation',
): Promise<void> {
	const columns =
		purpose === 'delivery'
			? [
					'attempt_count',
					'next_attempt_at',
					'lease_expires_at',
					'message_subject',
					'message_body',
					'provider_message_id',
					'accepted_at',
				]
			: ['delivered_at'];
	const rows = await prisma.$queryRaw<{ ready: boolean }[]>`
		SELECT (
			current_user::text = ${WORKER_DATABASE[purpose].role}
			AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user
				AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb)
			AND NOT has_schema_privilege(current_user,'public','CREATE')
			AND NOT has_any_column_privilege(current_user,'public.platform_admin_sessions','SELECT')
			AND NOT has_any_column_privilege(current_user,'public.password_credentials','SELECT')
			AND NOT has_any_column_privilege(current_user,'public.organization_payments','SELECT,INSERT,UPDATE')
			AND has_table_privilege(current_user,'public.organization_member_reminder_deliveries','SELECT')
			AND NOT EXISTS (
				SELECT 1 FROM unnest(${[...columns, 'status', 'updated_at', 'last_error_code']}::text[]) AS c(col)
				WHERE NOT has_column_privilege(current_user,'public.organization_member_reminder_deliveries',c.col,'UPDATE')
			)
			AND NOT has_column_privilege(current_user,'public.organization_member_reminder_deliveries','recipient_email','UPDATE')
			AND NOT has_column_privilege(current_user,'public.organization_members','email','UPDATE')
			AND has_column_privilege(current_user,'public.organization_members','reminder_email_suppressed_at','UPDATE')
				= ${purpose === 'reconciliation'}
		) AS ready
	`;
	if (rows[0]?.ready !== true) throw new Error('Reminder database is not ready.');
}
