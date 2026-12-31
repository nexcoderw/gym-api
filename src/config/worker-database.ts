/** Managed processes may use DATABASE_URL only with the job-specific login. */
export const WORKER_DATABASE = {
	delivery: { role: 'gym_reminder_sender', key: 'MEMBER_REMINDER_DELIVERY_DATABASE_URL' },
	reconciliation: {
		role: 'gym_reminder_reconciler',
		key: 'MEMBER_REMINDER_RECONCILIATION_DATABASE_URL',
	},
	invitations: { role: 'gym_invitation_worker', key: 'OWNER_INVITATION_WORKER_DATABASE_URL' },
} as const;
export type WorkerPurpose = keyof typeof WORKER_DATABASE;

export function workerDatabaseUrl(input: Record<string, unknown>, purpose: WorkerPurpose): string {
	const { key, role } = WORKER_DATABASE[purpose];
	const value = input[key] ?? input.DATABASE_URL;
	if (typeof value === 'string') {
		try {
			const url = new URL(value);
			if (
				decodeURIComponent(url.username) === role &&
				!url.searchParams.has('user') &&
				!url.searchParams.has('options')
			)
				return value;
		} catch {
			// Never expose credentials in validation errors.
		}
	}
	throw new Error('A restricted database login specific to this worker is required.');
}
