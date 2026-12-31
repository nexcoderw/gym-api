#!/usr/bin/env bash
set -euo pipefail

# Only use the fresh container's loopback port. Never accept an external test target.
unset TEST_MIGRATION_DATABASE_URL DATABASE_URL DIRECT_DATABASE_URL SHADOW_DATABASE_URL
unset BOOTSTRAP_POSTGRES_TESTS GYM_EMPTY_SCHEMA GYM_EPHEMERAL_LEDGER
export NODE_ENV=test
marker=$(node -p 'crypto.randomUUID()')
password=$(node -p 'crypto.randomUUID()')
export GYM_TEST_SENDER_PASSWORD="$(node -p 'crypto.randomUUID()')"
export GYM_TEST_RECONCILER_PASSWORD="$(node -p 'crypto.randomUUID()')"
owner=$(node -p 'crypto.randomUUID()')
container=$(docker run -d --rm --tmpfs /var/lib/postgresql -p 127.0.0.1::5432 \
	-e POSTGRES_DB=gym_test -e POSTGRES_PASSWORD="$(node -p 'crypto.randomUUID()')" \
	postgres:18-bookworm@sha256:d010eedf02d9fddccef1645e12d6ea4154b2b412606e130bc2149740613fcbc0)
trap 'docker stop -t 5 "$container" >/dev/null' EXIT
port=$(docker port "$container" 5432/tcp)
[[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
for attempt in {1..60}; do
	if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres -d gym_test >/dev/null; then
		break
	fi
	sleep 1
done
sql=(docker exec -i "$container" psql -X -U postgres -d gym_test -v ON_ERROR_STOP=1)
"${sql[@]}" <<SQL
CREATE ROLE gym_migrator LOGIN PASSWORD '$owner';
CREATE ROLE gym_test LOGIN PASSWORD '$password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE gym_reminder_sender LOGIN PASSWORD '$GYM_TEST_SENDER_PASSWORD' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE gym_reminder_reconciler LOGIN PASSWORD '$GYM_TEST_RECONCILER_PASSWORD' NOSUPERUSER NOBYPASSRLS;
ALTER DATABASE gym_test OWNER TO gym_migrator;
COMMENT ON DATABASE gym_test IS 'nexcode-gym:disposable-integration-test:$marker';
REVOKE ALL ON DATABASE gym_test FROM PUBLIC;
GRANT CONNECT ON DATABASE gym_test TO gym_test, gym_reminder_sender, gym_reminder_reconciler;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO gym_test, gym_reminder_sender, gym_reminder_reconciler;
ALTER ROLE gym_test SET statement_timeout = '15s';
SQL
export TEST_DATABASE_MARKER="$marker" TEST_DATABASE_URL="postgresql://gym_test:$password@$port/gym_test"
export OWNER_DASHBOARD_POSTGRES_TESTS=1
GYM_EMPTY_SCHEMA=1 npm run test:integration -- --runTestsByPath \
	test/integration/owner-dashboard-analytics-postgres.integration.spec.ts
(
	cd "../db"
	export TEST_MIGRATION_DATABASE_URL="postgresql://gym_migrator:$owner@$port/gym_test"
	npm run migration:test:deploy
	node node_modules/prisma/build/index.js migrate status --config prisma.test.config.ts
)
unset owner
"${sql[@]}" <<'SQL'
GRANT SELECT, INSERT, UPDATE, DELETE ON public.rate_limit_windows TO gym_test;
GRANT SELECT ON public.platform_admin_sessions, public.platform_staff TO gym_test;
GRANT SELECT, INSERT ON public.organization_memberships,
 public.organization_membership_roles, public.organization_roles TO gym_test;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.owner_mfa_challenges TO gym_test;
GRANT SELECT, INSERT, UPDATE ON public.owner_mfa_credentials, public.owner_sessions TO gym_test;
GRANT SELECT, INSERT ON public.password_credentials TO gym_test;
GRANT UPDATE (status) ON public.users TO gym_test;
GRANT SELECT, INSERT ON public.organizations, public.users, public.organization_members,
	public.organization_membership_plans, public.organization_member_subscriptions,
	public.organization_payments, public.organization_payment_allocations,
	public.organization_payment_audit_events, public.organization_payment_refunds TO gym_test;
GRANT UPDATE ON public.organization_member_subscriptions TO gym_test;
-- Registration locks the member and reads the current plan FOR SHARE.
GRANT UPDATE (updated_at) ON public.organization_members, public.organization_membership_plans TO gym_test;
GRANT SELECT, INSERT ON public.organization_feature_entitlements,
 public.organization_member_reminder_deliveries TO gym_test;
GRANT SELECT ON public.organizations, public.organization_members,
 public.organization_member_reminder_deliveries TO gym_reminder_sender, gym_reminder_reconciler;
GRANT SELECT ON public.organization_member_subscriptions, public.organization_feature_entitlements TO gym_reminder_sender;
GRANT UPDATE (status, updated_at, last_error_code, attempt_count, next_attempt_at, lease_expires_at,
 message_subject, message_body, provider_message_id, accepted_at)
 ON public.organization_member_reminder_deliveries TO gym_reminder_sender;
GRANT UPDATE (status, updated_at, last_error_code, delivered_at)
 ON public.organization_member_reminder_deliveries TO gym_reminder_reconciler;
GRANT UPDATE (updated_at, reminder_email_suppressed_at, reminder_email_suppression_reason)
 ON public.organization_members TO gym_reminder_reconciler;
SELECT format('GRANT USAGE ON TYPE %s TO gym_test, gym_reminder_sender, gym_reminder_reconciler', oid::regtype)
FROM pg_type WHERE typnamespace = 'public'::regnamespace AND typtype = 'e' \gexec
SQL
GYM_EPHEMERAL_LEDGER=1 npm run test:integration -- --testPathIgnorePatterns=platform-bootstrap-postgres
