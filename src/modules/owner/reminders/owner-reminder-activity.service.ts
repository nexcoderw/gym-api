import { createHash, randomUUID } from 'node:crypto';

import {
	ConflictException,
	ForbiddenException,
	HttpException,
	Injectable,
	NotFoundException,
	ServiceUnavailableException,
} from '@nestjs/common';
import {
	OrganizationMemberReminderChannel as ReminderChannel,
	OrganizationMemberReminderKind as ReminderKind,
	OrganizationMemberReminderStatus as ReminderStatus,
	TenantTransactionService,
	OrganizationStatus,
	type TenantTransactionCallback,
	type Prisma,
} from '@nexcoderw/gym-db';

import { memberToday } from '../members/owner-member-mapping.js';
import {
	ReminderActivityQueryDto,
	type ReminderActivityItemDto,
	type ReminderActivityResponseDto,
	QueuedReminderResponseDto,
	type SendManualReminderDto,
	UpcomingReminderQueryDto,
	type UpcomingReminderResponseDto,
} from './dto/reminder-activity.dto.js';
import { memberMayReceiveEmailReminder } from './member-reminder-policy.js';

const VISIBLE_STATUSES = [
	ReminderStatus.ACCEPTED,
	ReminderStatus.DELIVERED,
	ReminderStatus.BOUNCED,
	ReminderStatus.FAILED,
	ReminderStatus.UNCERTAIN,
] as const;

const UPCOMING_REMINDER_SELECT = {
	id: true,
	memberId: true,
	planName: true,
	endDate: true,
	member: {
		select: {
			name: true,
			isSynthetic: true,
			email: true,
			reminderEmailOptedOutAt: true,
			reminderEmailSuppressedAt: true,
		},
	},
	reminderDeliveries: {
		where: { kind: ReminderKind.MANUAL, channel: ReminderChannel.EMAIL },
		select: { status: true },
		take: 1,
	},
} satisfies Prisma.OrganizationMemberSubscriptionSelect;

type UpcomingReminderRow = Prisma.OrganizationMemberSubscriptionGetPayload<{
	select: typeof UPCOMING_REMINDER_SELECT;
}>;

const MANUAL_REMINDER_SELECT = {
	id: true,
	memberId: true,
	startDate: true,
	endDate: true,
	cancelledAt: true,
	member: {
		select: {
			isSynthetic: true,
			email: true,
			archivedAt: true,
			reminderEmailOptedOutAt: true,
			reminderEmailSuppressedAt: true,
		},
	},
} satisfies Prisma.OrganizationMemberSubscriptionSelect;

type ManualReminderRow = Prisma.OrganizationMemberSubscriptionGetPayload<{
	select: typeof MANUAL_REMINDER_SELECT;
}>;

/** Scoped owner reminder operations; provider identifiers and recipient addresses remain private. */
@Injectable()
export class OwnerReminderActivityService {
	constructor(private readonly tenants: TenantTransactionService) {}

	private async scoped<T>(
		organizationId: string,
		operation: TenantTransactionCallback<T>,
	): Promise<T> {
		try {
			return await this.tenants.run({ organizationId }, async (tx) => {
				const active = await tx.organization.findFirst({
					where: { id: organizationId, status: OrganizationStatus.ACTIVE },
					select: { id: true },
				});
				if (!active) throw new ForbiddenException('Active gym access is required.');
				return operation(tx);
			});
		} catch (error: unknown) {
			if (error instanceof HttpException) throw error;
			throw reminderUnavailable(error);
		}
	}

	async upcoming(
		organizationId: string,
		query: UpcomingReminderQueryDto,
		now = new Date(),
	): Promise<UpcomingReminderResponseDto> {
		return this.scoped(organizationId, async (tx) => {
			const today = memberToday(now);
			const end = addDays(today, 14);
			const where: Prisma.OrganizationMemberSubscriptionWhereInput = {
				organizationId,
				cancelledAt: null,
				startDate: { lte: new Date(`${today}T00:00:00.000Z`) },
				endDate: {
					gte: new Date(`${today}T00:00:00.000Z`),
					lte: new Date(`${end}T00:00:00.000Z`),
				},
				member: { is: { archivedAt: null, isSynthetic: false } },
				...(query.search === undefined
					? {}
					: {
							OR: [
								{ member: { is: { name: { contains: query.search, mode: 'insensitive' } } } },
								{ planName: { contains: query.search, mode: 'insensitive' } },
							],
						}),
			};
			if (query.cursor !== undefined) {
				const cursor = await tx.organizationMemberSubscription.findFirst({
					where: { ...where, id: query.cursor },
					select: { id: true, endDate: true },
				});
				if (cursor === null) throw new NotFoundException('Reminder page is no longer available.');
				where.AND = [
					{
						OR: [
							{ endDate: { gt: cursor.endDate } },
							{ endDate: cursor.endDate, id: { gt: cursor.id } },
						],
					},
				];
			}
			const rows: UpcomingReminderRow[] = await tx.organizationMemberSubscription.findMany({
				where,
				select: {
					...UPCOMING_REMINDER_SELECT,
					reminderDeliveries: {
						...UPCOMING_REMINDER_SELECT.reminderDeliveries,
						where: { ...UPCOMING_REMINDER_SELECT.reminderDeliveries.where, organizationId },
					},
				},
				orderBy: [{ endDate: 'asc' }, { id: 'asc' }],

				take: query.limit + 1,
			});
			const hasMore = rows.length > query.limit;
			return {
				items: rows.slice(0, query.limit).map((row) => ({
					subscriptionId: row.id,
					memberId: row.memberId,
					memberName: row.member.name,
					planName: row.planName,
					endDate: row.endDate.toISOString().slice(0, 10),
					daysRemaining: daysBetween(today, row.endDate.toISOString().slice(0, 10)),
					canSend: memberMayReceiveEmailReminder(row.member) && row.reminderDeliveries.length === 0,
					manualStatus: row.reminderDeliveries[0]?.status ?? null,
				})),
				nextCursor: hasMore ? (rows[query.limit - 1]?.id ?? null) : null,
			};
		});
	}
	async queueManual(
		organizationId: string,
		subscriptionId: string,
		input: SendManualReminderDto,
		now = new Date(),
	): Promise<QueuedReminderResponseDto> {
		return this.scoped(organizationId, async (tx) => {
			const today = memberToday(now);
			const row: ManualReminderRow | null = await tx.organizationMemberSubscription.findFirst({
				where: {
					id: subscriptionId,
					organizationId,
					member: { is: { isSynthetic: false } },
				},
				select: MANUAL_REMINDER_SELECT,
			});
			if (row === null) throw new NotFoundException('Membership registration not found.');
			const email = row.member.email?.trim();
			if (
				row.cancelledAt !== null ||
				row.member.archivedAt !== null ||
				!memberMayReceiveEmailReminder(row.member) ||
				email === undefined ||
				email === '' ||
				row.startDate.toISOString().slice(0, 10) > today ||
				row.endDate.toISOString().slice(0, 10) < today ||
				row.endDate.toISOString().slice(0, 10) > addDays(today, 14)
			) {
				throw new ConflictException('This membership is not eligible for an email reminder.');
			}
			const id = randomUUID();
			const providerIdempotencyKey = createHash('sha256')
				.update(
					[
						'member-reminder-v1',
						organizationId,
						subscriptionId,
						ReminderKind.MANUAL,
						ReminderChannel.EMAIL,
					].join('\x1f'),
				)
				.digest('hex');
			const created = await tx.organizationMemberReminderDelivery.createMany({
				data: [
					{
						id,
						organizationId,
						memberId: row.memberId,
						memberSubscriptionId: subscriptionId,
						kind: ReminderKind.MANUAL,
						channel: ReminderChannel.EMAIL,
						dueDate: new Date(`${today}T00:00:00.000Z`),
						recipientEmail: email,
						messageSubject: input.subject.trim(),
						messageBody: input.body.trim(),
						nextAttemptAt: now,
						providerIdempotencyKey,
					},
				],
				skipDuplicates: true,
			});
			if (created.count !== 1) {
				throw new ConflictException('A manual reminder already exists for this membership.');
			}
			return { id, status: ReminderStatus.QUEUED };
		});
	}
	async list(
		organizationId: string,
		query: ReminderActivityQueryDto,
	): Promise<ReminderActivityResponseDto> {
		return this.scoped(organizationId, async (tx) => {
			const rows = await tx.organizationMemberReminderDelivery.findMany({
				where: { organizationId, status: { in: [...VISIBLE_STATUSES] } },
				select: {
					id: true,
					memberId: true,
					kind: true,
					status: true,
					dueDate: true,
					acceptedAt: true,
					deliveredAt: true,
					member: { select: { name: true } },
					subscription: { select: { planName: true, endDate: true } },
				},
				orderBy: [{ dueDate: 'desc' }, { id: 'desc' }],
				take: query.limit,
			});
			return {
				items: rows.map((row): ReminderActivityItemDto => ({
					id: row.id,
					memberId: row.memberId,
					memberName: row.member.name,
					planName: row.subscription.planName,
					kind: row.kind,
					status: row.status,
					dueDate: row.dueDate.toISOString().slice(0, 10),
					endDate: row.subscription.endDate.toISOString().slice(0, 10),
					acceptedAt: row.acceptedAt?.toISOString() ?? null,
					deliveredAt: row.deliveredAt?.toISOString() ?? null,
				})),
			};
		});
	}
}

function addDays(day: string, count: number): string {
	const value = new Date(`${day}T00:00:00.000Z`);
	value.setUTCDate(value.getUTCDate() + count);
	return value.toISOString().slice(0, 10);
}

function daysBetween(start: string, end: string): number {
	return Math.round(
		(Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / 86_400_000,
	);
}

function reminderUnavailable(cause: unknown): ServiceUnavailableException {
	return new ServiceUnavailableException(
		{
			code: 'REMINDER_ACTIVITY_UNAVAILABLE',
			message: 'Reminder activity is temporarily unavailable.',
		},
		{ cause },
	);
}
