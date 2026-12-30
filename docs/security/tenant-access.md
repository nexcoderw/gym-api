# Tenant access inventory

## Request boundary

Owner authentication verifies the session and MFA. The owner portal resolves the selected gym against
live membership, OWNER assignment and active organization. Apply the feature guard before business
operations. A slug, request header, cursor or valid UUID alone grants no access. Retain organization
predicates in reads, writes, joins, replays and cursor validation.

The following paths are relative to `src/modules`. Each owner business operation runs through
`TenantTransactionService`. Keep helper calls on the transaction client.

| Owner path                                           | Records and operations                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `owner/entitlements`                                 | Read effective OrganizationFeatureEntitlement keys and count required grants in their validity window.                                                                                                                                                                   |
| `owner/membership-plans`                             | List, retrieve, create, change and archive OrganizationMembershipPlan records.                                                                                                                                                                                           |
| `owner/members`                                      | Search, page, retrieve, register, edit and archive OrganizationMember records. Read plan snapshots and history. Register, renew and cancel OrganizationMemberSubscription records, including replay checks.                                                              |
| `owner/payments`                                     | Read member balances, subscriptions and ledger pages. Record payments and allocations, replay requests, void payments and record refunds. Keep OrganizationPayment, OrganizationPaymentAllocation, OrganizationPaymentRefund and OrganizationPaymentAuditEvent together. |
| `owner/dashboard`                                    | Aggregate members, registrations, payments and refunds for the selected gym and reporting dates.                                                                                                                                                                         |
| `owner/reports`                                      | Read gym name and scoped ledger data for summaries and PDF batches. Render after retrieval.                                                                                                                                                                              |
| `owner/reminders/owner-reminder-activity.service.ts` | Recheck active Organization. Read eligible subscriptions, member preferences and associated OrganizationMemberReminderDelivery rows. Validate cursors against the same search and gym. Queue manual email once and list visible outcomes.                                |

## Other access paths

The platform and owner HTTP modules share the API database pool. Separate authentication, permissions
and service boundaries control their actions. A database login for a job must never serve HTTP.

| Path                                 | Authority and operations outside ordinary owner transactions                                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `owner/auth`                         | Resolve the user, password, MFA, sessions, OrganizationMembership, OrganizationMembershipRole, OrganizationRole and active Organization before choosing a tenant. Recheck access on requests.                                                                                  |
| `owner/enrollment`                   | Verify OrganizationOwnerInvitation and OrganizationOwnerEnrollmentChallenge, consume proofs, link user and membership, assign OWNER and write OrganizationOwnerAcceptanceAuditEvent atomically. The invitation determines the gym.                                             |
| `platform/organizations`             | Permission-gated directory, detail, creation, profile and lifecycle changes, counts and OrganizationAuditEvent writes.                                                                                                                                                         |
| `platform/organization-entitlements` | Read and update gym feature settings with version checks and OrganizationFeatureEntitlementAuditEvent history.                                                                                                                                                                 |
| `platform/owner-onboarding`          | Manage invitations and OrganizationOwnerInvitationDelivery queue, delivery status and OrganizationOwnershipAuditEvent. The separate invitation job processes that queue under its own identity.                                                                                |
| `owner/reminders` jobs               | Discover up to 25 candidates per query across gyms, returning identifiers and claim metadata only. Recheck each gym inside its transaction before reading recipient data. Scope maintenance, claims, finalization and suppression by gym. Call providers outside transactions. |
| `scripts/synthetic-data`             | Operator-only staging preflight and imports for members, subscriptions, payments and reminders. Review target and batch before use. Test fixtures belong only in a verified disposable database.                                                                               |

Global user credentials, platform staff and permissions, session and MFA state, bootstrap and shared
rate limits have separate identity or infrastructure controls. Readiness examines schema compatibility.
Neither platform permissions nor a worker login authorize an owner portal request.

## Worker rollout

Provision separate restricted logins before restarting jobs. Use one secret per process. A job-specific
variable takes priority over its process-local `DATABASE_URL`. Never put worker credentials in HTTP
configuration. Keep provider credentials separate.

| Job                     | Required login            | Optional URL variable                         |
| ----------------------- | ------------------------- | --------------------------------------------- |
| Manual reminders        | `gym_reminder_sender`     | `MEMBER_REMINDER_DELIVERY_DATABASE_URL`       |
| Provider reconciliation | `gym_reminder_reconciler` | `MEMBER_REMINDER_RECONCILIATION_DATABASE_URL` |
| Owner invitations       | `gym_invitation_worker`   | `OWNER_INVITATION_WORKER_DATABASE_URL`        |

Review inherited and PUBLIC grants, role membership, schema privileges and table ownership. Exclude
administrative, migration, credential, ledger and RLS bypass rights. Both reminder jobs need to read
organizations, members and deliveries. The sender also reads subscriptions and feature grants.
Limit updates to lease, retry, status and provider outcome fields plus message cleanup for delivery.
Reconciliation updates status and delivery time and can suppress the matching member email after
a bounce or complaint. See `scripts/test-postgres.sh` for the tested column lists. Invitation workers
need the onboarding lock, delivery and audit operations only. Keep the invitation integrity gate enabled.
If a check fails, pause that job and repair the login or grants. Never substitute the API role.

## Database enforcement

The DB migration `20261231204500_enforce_tenant_row_security` requires organization scope for members,
member subscriptions, payments, allocations, refunds and payment audit events. The HTTP readiness
probe checks that all six tables enforce row security for the connected role and have one expected
policy with both expressions. Review the actual policy definitions and effective grants using the
DB README. The probe checks structure only. The application remains responsible for choosing an
authorized gym. Branch context cleanup is tested, but the schema has no branch entity.

Platform directory lookups continue on the organization registry. They have no policy exception
for member or ledger data. Membership plans, reminder outbox, entitlements and onboarding remain
outside this migration. Worker discovery must avoid joining protected member rows until after
selecting a gym. Delivery skips synthetic recipients at claim time when due. Reconciliation rotates
synthetic rows out of the oldest batch without sending recipient data to the provider.

Pause existing jobs before the migration. Resume only the matching worker release after checking
readiness and restricted-role delivery with fictional fixtures. Never grant workers BYPASSRLS.
