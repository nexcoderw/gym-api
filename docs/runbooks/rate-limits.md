# Shared rate limits

## Release sequence

1. Deploy the DB expansion through the reviewed migration process. Grant the API role SELECT,
   INSERT, UPDATE and DELETE on public.rate_limit_windows. Verify statement and lock timeouts
   for that role under expected load. Connection acquisition alone does not bound a blocked query.
2. Pin the API workflow's DB_REVISION to the published DB commit containing the migration and
   rerun both PostgreSQL jobs. Keep the same peppers, thresholds, windows and handler names across
   replicas. A change to key material or handler names starts fresh counters.
3. Protect every browser entry point, including Admin, Manager and any public API listener. Block
   direct access to origin ports. Restrict the internal API listener to authenticated frontend
   infrastructure. Network quotas belong before the frontend combines users onto a single socket.
4. Verify the edge checks below. Only then set RATE_LIMIT_INGRESS_CONFIGURED=true and roll out
   the new API. This flag acknowledges operator verification. It cannot inspect the network.
   Retain one replica until all checks pass. A rollback to the old API requires its previous
   single-instance setting, one replica and continued edge protection. Leave the table intact.

## Example for a directly exposed Nginx ingress

Use the equivalent policy on the existing gateway. These starting rates need capacity testing,
including clients behind shared NAT. For Nginx, place these directives in the http context.
The peer must be the actual client. Behind a CDN, enforce there or use authenticated, allowlisted
proxy infrastructure that overwrites inbound identity headers. Never key limits on arbitrary
X-Forwarded-For, Forwarded or X-Real-IP values.

```nginx
map $uri $gym_sensitive_peer {
    default "";
    ~*^/api/(auth/(login|mfa)|enrollment|v1/((owner|platform)/auth|owner-enrollment|owner-invitations))(/|$) $binary_remote_addr;
}
limit_req_zone $binary_remote_addr zone=gym_public:20m rate=20r/s;
limit_req_zone $gym_sensitive_peer zone=gym_credentials:10m rate=30r/m;
```

Include both limits in each public server context. Locations with their own limit_req rules
must include both as well. Keep private service traffic on a separate listener. Health routes
skip the database limiter to preserve liveness and the bounded readiness probe. Restrict probes
to monitoring infrastructure where possible.

```nginx
limit_req_status 429;
limit_req zone=gym_public burst=60 nodelay;
limit_req zone=gym_credentials burst=12 nodelay;
```

Validate the effective configuration with nginx -t. In staging, confirm that varying forwarded
headers and accounts from one source still reaches the network 429, a separate client has its
own quota, and the API origin is unreachable from outside. Test all aliases and rewrites.
Nginx zones share state across workers on a host. Multiple ingress hosts require a coordinated
gateway quota or an explicitly reviewed fleet budget. Restarting an edge can reset its local
quota. Restarting an API replica preserves PostgreSQL counters.

## Application behavior and monitoring

Each Nest handler has a fixed window. Its key includes a keyed digest of the normalized login
email, submitted challenge, invitation or session credential as appropriate. Anonymous requests
without usable credentials fall back to the socket peer. Subject selection runs before validation
and grants no authority. Rotating invalid credentials can create distinct buckets, which is why
the independent edge quota is mandatory.

Login also reserves an account attempt before password verification, separately for owner and
platform. Defaults allow five reservations per fifteen minutes and ten login requests per minute.
Failures retain the reservation. A successful session or MFA challenge clears the account window
only when no subsequent hit changed it. The route quota still applies. Blocked requests return
429 without moving expiry. PostgreSQL determines time. Expired counters reset on use. Traffic
schedules cleanup after 30 seconds in batches of 2,000 with a one-second delay after full batches.
Idle deployments can retain expired digests until traffic resumes.

A failed counter write returns a generic, uncached 503 before protected work. There is no local
fallback. Recovery uses surviving rows automatically. A reset or cleanup failure logs a fixed
warning and leaves expiry in effect. Monitor 429 and 503 rates, reset and cleanup warnings,
pool waits, lock waits, expired row backlog, table size and autovacuum. Avoid logging keys,
credentials or request bodies. Measure the added database round trip per guarded operation and
the additional account writes on login before increasing replica count.
