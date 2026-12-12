# Tenancy and row-level security

`TENANCY_DRIVER` chooses how tenant context is stored:

| Driver   | Database | What it does                                                                                                                                                                                                          |
| -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`   | any      | No `tenant` table. Middleware still sets an async-local default tenant (`id` 1). It does not query `tenant` or run `SET LOCAL`.                                                                                       |
| `column` | any      | Creates a `tenant` table and `users.tenant_id`. Requests resolve the tenant in application code (ALS). No Postgres `SET LOCAL` / `set_config`. Use this on SQLite and MySQL, or on Postgres when you do not want RLS. |
| `rls`    | Postgres | Same tenant table plus `SET LOCAL` / `set_config('app.tenant_id')` on the connection that runs queries. SQLite and MySQL cannot do this. The feature compiler rejects RLS on those engines before generation.         |

The default in core (unset env) is `rls`. Generated apps write the driver you picked into `.env.example`. Hobby SQLite defaults to `none`.

HTTP and jobs establish an owned execution with an explicit tenant, then run its
selected `DatabaseSession` through `ScopedPolicy.run(database, { kind: "tenant",
tenantId }, work)`. This installs transaction-local RLS settings. Trusted migration,
seed and audit operations request the explicit bypass policy; auth lookups request
an identifier-limited policy. The application supplies these capabilities; no
ambient tenant helper selects a default connection. Column tenancy remains an
application constraint, while PostgreSQL RLS provides database enforcement.

## Generated applications

The Postgres RLS acceptance profile sets `TENANCY_DRIVER=rls`. The generated schema creates a `tenant` table, seeds slug `default` (id `1`), stores `users.tenant_id`, and keeps application data tables for you to define with their tenant columns and policies. Postgres RLS apps emit `app_current_tenant_id` / `app_bypass_rls` / `app_bypass_identifier` helpers and `ENABLE` + `FORCE ROW LEVEL SECURITY` on `users` via `generatedRlsBootstrapSql`. Cookie `sessions`, `api_tokens`, and `auth_one_time_tokens` get a join policy (`users.tenant_id = app_current_tenant_id()`) plus the identifier pin on the real key columns. Auth directory lookups, cookie session reads and writes, token mint, password reset, email verify, and one-time token consume/insert use their owned session's identifier-limited scoped policy, which sets `app.bypass_identifier` and does not set unbounded `app.bypass_rls`. Session and token loads select the auth row first, then the user by id, because a JOIN cannot match both policies at once. One-time consume passes `hashOneTimeToken(token)` so the policy can match `token_hash`. Those policies apply to non-superuser, non-`BYPASSRLS` roles. Generated Compose still creates a `postgres` superuser for volume init, GRANT, migrate, and `migrate:fresh` DROP. Runtime `DATABASE_URL` uses `strata_app` (`NOSUPERUSER` `NOBYPASSRLS`), including `--no-docker`. `db/ensure-postgres-app-role.sql` is repeatable on an existing volume; docker-entrypoint-initdb.d still runs only on first empty volume. Live `pg_roles` inspection runs on each owned RLS runtime connection after it opens. Username `postgres` or `root` is the URL denylist fast path. Named superuser (`deploy`) is the live inspect. The generated security E2E denylist test is the postgres URL fast path. The live inspect e2e is `assertRlsLiveDatabaseRole()` on the `strata_app` pool. It inspects `APP_DATABASE_URL` if set, else `DATABASE_URL`, and never `MIGRATION_DATABASE_URL`. `hiroapp-team` is `TENANCY_DRIVER=none`, so FORCE RLS and the live rls role check are not the control there. SCIM isolation is tenant GUC plus `WHERE tenant_id`. `currentTenantId()` throws if ALS is missing. `createHealthRoutes` without `pingOnHealth` is always 200 JSON and does not inspect application tables. Generated `/health` checks infrastructure/schema outside tenant admission without returning rows or bypassing RLS (recorded starter migration 200, missing migration or unreadable history 503). Docker HEALTHCHECK fetches `/health`.

The retained example layer presets `hiroapp-hobby` and `hiroapp-team` set `TENANCY_DRIVER=none`. A SQLite or MySQL app that wants tenant rows should pass `--tenancy=column`.

## Auth lookups before tenant GUC

Auth middleware runs before tenant middleware. Lookups that must succeed before `app.tenant_id` is set either bypass RLS or stay off RLS.

| Table                                             | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Generated `users`                                 | `ENABLE` + `FORCE ROW LEVEL SECURITY` on `--tenancy=rls`. Auth directory `findById` / `findByEmail` select identifier-limited scoped policy with that id or email. Token lookup selects `api_tokens` by `token_hash`, then `users` by `user_id`. Password reset, email verify, MFA enroll, and recovery-hash updates also wrap that identifier-scoped GUC so guest requests (tenant `1`) can update a user in another tenant. After tenant GUC is set, ordinary user queries (including SCIM) are tenant-scoped. |
| Generated `api_tokens` (fixture name `api_token`) | `ENABLE` + `FORCE ROW LEVEL SECURITY` with a join to `users.tenant_id`, plus identifier match on `token_hash` or `user_id::text`. Bearer lookup runs in auth middleware **before** tenant middleware, so it selects identifier-limited policy for `token_hash`, then a second scope for `user_id`. Token mint wraps the user id so a guest request (tenant `1`) can insert a row for a user in another tenant.                                                                                                   |
| Generated `sessions`                              | Same join policy as `api_tokens`, plus identifier match on `id` or `user_id::text`. Cookie session load selects the session by id, then the user by `user_id`. Session create/destroy select identifier-limited scoped policy with the session id or user id. Identifier policy for a user id may see that user's sessions and tokens. That is the session-create pin, not a one-row-only policy.                                                                                                                |
| Generated `auth_one_time_tokens`                  | Same join policy, plus identifier match on `token_hash` or `user_id::text`. Insert wraps the user id. Consume wraps `hashOneTimeToken(token)` so guest password-reset and verify links work for users outside tenant `1`.                                                                                                                                                                                                                                                                                        |
| Optional membership joins                         | If your app uses membership middleware, it also runs **before** tenant middleware so roles exist for the rest of the request. Generated applications do not use org membership. It stores `users.tenant_id`.                                                                                                                                                                                                                                                                                                     |

Global middleware order: auth, then membership, then tenant. Do not reverse that order.

## Default tenant for anonymous requests

Unauthenticated requests still need a tenant (login, register, CSRF). They use tenant `1` (`DEFAULT_TENANT`).

Anonymous tenant selection is independent of public-read admission. `FEATURE_PUBLIC_READS` never enables tenant headers. Explicit development selection requires `TENANT_DEV_HEADERS=true` and a non-production environment; production/staging reject that flag. See the trusted public tenancy contract below.

Authenticated non-admin users are pinned to their account tenant. Global admins may override with `x-tenant-id`.

## Background jobs

Jobs touching RLS tables must establish a fresh owned execution from a trusted actor/tenant envelope, then use its explicit scoped policy and selected session. A tenant ID in arbitrary queue payload data is not trusted identity. Authenticated queue handoffs bind the application audience, job name and payload; unsigned system work requires an explicit execution policy. Do not inherit a closed HTTP scope or leftover pooled tenant/bypass settings. Execution envelopes name a tenant by id only (`tenant: { id }`, a `TenantRef`); a `slug` or any other field is rejected at admission. A job whose verified envelope carries a tenant id has that tenant resolved through the application's `resolveTenant` before the attempt starts, and runs inside the resolved `TenantContext`, as HTTP requests and outbox listeners do. The lookup is a privileged read, because under RLS no tenant scope exists yet. If the tenant cannot be established, the attempt fails before the job is constructed. A missing or mismatched tenant, or an answer that cannot be copied (a throwing property getter, or metadata `structuredClone` rejects), is recorded as a failed job at once. A resolver that throws is retried within the queue retry policy, then recorded. `context.tenant` is a frozen copy of the resolved `TenantContext`, so later changes to the resolver's object (a cached one, for example) cannot move the running job to another tenant. Outbox listeners get the same copy. Tenant-aware services such as the cache partition and throttles therefore apply to it. Tenant context in a job does not mean the database is tenant-scoped: call `runWithTenantDatabase(database, policy, tenant, work)` before tenant queries, as commands do.

To have the framework do that for a whole job, set `tenantScope = 'database'`:

```ts
class RebuildReport extends Job<{ reportId: number }> {
	override readonly tenantScope = 'database';

	override async handle(payload: { reportId: number }, context?: JobContext) {
		const tx = context!.tenantDatabase!; // scoped to the job's verified tenant
		await tx.execute({
			text: 'UPDATE reports SET stale = false WHERE id = $1',
			params: [payload.reportId],
		});
	}
}
```

- Each attempt runs inside `runWithTenantDatabase` for the job's verified tenant, and the job receives that transaction as `context.tenantDatabase`. The unscoped `context.database` is not provided, so a tenant query cannot run unscoped by mistake.
- The attempt is one transaction: its writes commit together or roll back together, and a retried attempt starts clean. Keep such jobs short, and avoid slow external calls inside them, since the transaction holds a connection for the whole attempt.
- A scoped job dispatched without a tenant fails (and is recorded as a failed job) instead of running unscoped. Bare `SyncQueue` and `AsyncQueue`, which have no database or tenant, refuse to dispatch it.
- Like `runWithTenantDatabase`, it needs PostgreSQL row-level security (`tenancy: 'rls'`).

Webhook dispatch jobs require `tenantId` and scope lookup and delivery to that tenant. Blocked outbound URLs (`assertSafeOutboundUrl`) are recorded and do not fail the originating model write.

Owned session transactions defer after-commit repository/model effects until durability. A throw drops those events. Re-entering a same-tenant scope on an active connection uses a SQL savepoint and restores the outer tenant, bypass, and bypass-identifier settings. Switching tenants inside an active transaction is rejected. Await sibling scopes sequentially. An exception converted to an HTTP error response by framework error handling rolls the open transaction or savepoint back; a normal 4xx return does not. See [DATABASE.md](./DATABASE.md) and [INTEGRATIONS.md](./INTEGRATIONS.md#outbound-webhooks).

## Tenant context shape

`TenantContext` is `{ id, slug, metadata? }`. It has no index signature: put application
fields (plan, region, locale) in `metadata`, which your `resolveTenant` fills from the
tenant row. HTTP keeps only these three fields when it snapshots the resolved tenant.

## Tenant-scoped cache

When tenancy is enabled (`rls` or `column`), the cache is partitioned by tenant by default. A `tenancy: 'none'` application keeps one shared cache: HTTP runs as its single tenant while commands and jobs run outside it, and partitions would hide their invalidations from each other. `createCacheStore` wraps every driver
(array or Redis) in a `ScopedCacheStore`. On each call it resolves the active tenant
from the tenant context that middleware, owned executions and the outbox worker set.
Keys, tags and prefix invalidations are qualified as `tenant:<id>:…`, so one tenant
can neither read nor flush another tenant's entries. Application-wide keys and tags are
stored under their own `global:` namespace, so a global key that happens to spell
`tenant:5:report` is still application-wide, not tenant 5's `report`. This applies to
`cachedJson` too.

- Work with no tenant context, such as boot, CLI commands and system jobs, uses the
  application-wide cache, which no tenant can reach.
- A tag flush made outside any tenant reaches the tag in every partition, so a system
  write (a command, a scheduled task, a seeder) cannot leave tenant copies stale. A flush
  inside a tenant reaches only that tenant. Key and prefix invalidations stay within the
  current partition.
- Inside a tenant, `clear()` removes only that tenant's partition. Outside any tenant,
  `clear()` removes every entry, all tenants included. `size()` always reports the
  whole store.
- Automatic model-cache invalidation records the writer's partition in the
  `cache.invalidate-tags` job payload as `scope`. The system job flushes that partition
  through `runInCacheScope`, even though queue jobs carry no tenant context. Jobs queued
  before upgrading have no `scope` and flush in whatever context the worker runs them.
- A scoped entry stores each application tag twice (in its partition and as a
  cross-partition alias) plus one membership tag. Every driver allows 32 tags per entry,
  which leaves 15 application tags per scoped entry.
- Upgrading moves new entries under scoped keys. Entries cached before the upgrade
  become cold misses and expire on their own TTL.

Commands and scheduled tasks are application-wide work: they run outside any tenant, even
when the execution envelope names one. To do per-tenant work in a command or scheduled task,
enter the tenant with `runWithTenantDatabase(database, policy, tenant, work)`. That
establishes the tenant database scope and the tenant context together, so cache reads and
writes inside it use that tenant's partition. Without it, they use the application-wide
cache.

To share one cache across tenants, opt out: `defineApp({ tenantScopedCache: false })`,
or `tenantScoped: false` for `createCacheStore`/`createCacheBindings`. Do this only if
every key and tag your application uses is already tenant-qualified or genuinely
global. If code must target a known partition, wrap it in
`runInCacheScope(tenantCacheScope(tenant), work)` from
`@getstrata/core/cache/tenantCacheScope`. Pass `null` instead to target the
application-wide cache.

### Application metadata and quota policies

Core tenant context now requires only `id` and `slug`. Optional `metadata` is trusted application data (`Readonly<Record<string, unknown>>`); core does not interpret plans, regions, prices or entitlements. `resolveTenant(id)` selects only identity columns, so new generated tenant tables need no commerce columns. Existing plan/region columns and historical migrations can remain until the application explicitly migrates them. Additional context fields remain opaque extensions for source compatibility, but the default resolver no longer loads them.

With tenancy enabled, bind `CORE_TENANT_RESOLVER_TOKEN` from `@getstrata/core/contracts/serviceTokens` to an asynchronous application resolver before constructing routes. The kernel uses it after authentication selects the tenant ID. It must return that same ID; null produces 403 rather than falling back to a different tenant, and returning another identity is rejected. Direct middleware callers can pass `createTenantMiddleware({ resolveTenant })`. Resolve metadata from trusted persistence, never a caller-supplied plan/entitlement header. The resolver cannot change tenant selection, public-access policy, RLS or membership checks. Single-tenant `TENANCY_DRIVER=none` retains the synthetic default identity. Durable outbox workers have their own `resolveTenant` option; supply the same application resolver there when listeners require metadata.

Bind `CORE_THROTTLE_QUOTA_POLICY_TOKEN` to a synchronous `ThrottleQuotaPolicy` for the kernel's throttled API routes, or pass `quotaPolicy` directly to `createThrottleMiddleware` / `createMemoryThrottleMiddleware`:

```ts
import { CORE_THROTTLE_QUOTA_POLICY_TOKEN } from '@getstrata/core/contracts/serviceTokens';

container.set(CORE_THROTTLE_QUOTA_POLICY_TOKEN, ({ tenant, maxAttempts }) => {
	return tenant?.metadata?.entitlement === 'education' ? 240 : maxAttempts;
});
```

The policy receives the request, current tenant, framework-resolved user/token/client identity, registered route template (or `__unmatched__`) and configured base limit. It returns a non-negative safe integer: zero denies every request. Missing/unknown metadata should use an application-defined conservative limit. The policy runs before store consumption; invalid results or exceptions produce a secret-safe 503. Keep it fast and synchronous: load metadata in the trusted tenant resolver, rather than making provider calls in the policy. The fixed window (`decaySeconds`) and bucket namespace/tenant/method/route/identity remain framework mechanisms. Changing a quota does not reset its current counter. Redis increment and expiry stay atomic; Redis failures still produce 503 without a local fallback. All replicas must deploy the same policy and window configuration.

Kernel login, registration and SCIM protections retain their dedicated configured limits; the API quota token does not loosen them. Explicit local throttles can use the same policy, but retain their existing process-local storage semantics; bounded storage and normalized local bucket identities are a separate follow-up.

**Migration / compatibility:** `rateLimitMultiplierForPlan` is removed from public exports. Redis throttles no longer apply implicit free/pro/enterprise multipliers. Applications relying on those limits must explicitly install their own policy and metadata resolver before rollout. This is a public behavior/source change, not a patch-only release. No automatic database deletion or data migration is performed. New generated tenant seeds insert only the slug; old applications can keep their schema and add commerce migrations themselves.

### Bounded process-local throttles

API, login and SCIM memory throttles now share a bounded fixed-window store. Each middleware retains at most 10,000 hashed buckets by default (`maxBuckets`, configurable from 1 to 1,000,000), and removes at most 32 expired entries per attempt (`pruneBatchSize`, from 1 to 1024), plus a directly expired target if necessary. Fixed expiry and insertion order avoid full-map scans. Idle stores retain bounded expired entries until the next attempt or disposal; no sweeping timer keeps the process alive. Expiry uses a monotonic clock, so wall-clock corrections do not extend lockouts. Windows must be finite, non-negative, and at most 2,147,483,647 milliseconds.

A full store rejects new identities with the framework's 503/Retry-After response, except for the kernel's API limit: there, later identities share one overflow bucket per limit, sized for `overflowIdentities` identities (default 100), and past 1,024 distinct limits per window it answers 503. Login, registration and SCIM never overflow, so a flood of identities cannot raise the attempts allowed against one account. Existing identities keep their counters, including lockouts: eviction of live buckets would allow identity flooding to reset those limits. Bounds apply per scope (API, login, registration, or a custom `keyPrefix`) and window length within a store, at most 64 such pairs per store; a middleware with its own store has its own bounds. Expose `stats()` for retained bucket count, last bounded pruning batch and disposal state; call `dispose()` to clear owned state and reject subsequent use. These stores remain local to one process and do not provide cross-replica rate limits.

Generic local buckets now use the same namespaced tenant/method/registered-route/trusted user-token-client identity as Redis throttles. Unknown paths collapse to `__unmatched__`; arbitrary Authorization values cannot create authenticated identities. Login buckets additionally use normalized email, and SCIM buckets use a hashed presented credential. Local login/SCIM state is now owned by each middleware instance rather than a process-global map; distinct instances do not share counters. Use one configured instance for routes intended to share a local limiter. Never treat instance recreation as a lockout-reset mechanism.

### One throttle store per application (7.0)

Every HTTP kernel of an application counts against one throttle store: Redis when `REDIS_URL` is set, otherwise one bounded memory store. The application context creates it on first use and closes it with the application; a kernel built outside an application context owns its own store. API, login and registration limits are separate scopes in that store: their own keys and, in memory, their own bucket bounds and overflow. SCIM routes keep their own throttle and Redis connection per route until the credential limiter replaces them.

A throttled route counts each request once. The kernel applies the API limit after authentication and tenant selection and before the business invocation opens its transaction, so a refused request does no tenant work and the quota policy sees the request's tenant. Routes declare the limit: `kernel.wrap('api', ...)`, `kernel.wrapApi(...)`, `kernel.wrapRouteMap(...)` and module routes are throttled; nesting them does not count a request twice. `kernel.group('api')` holds only CSRF protection. IPv6 clients count per /64 prefix. IPv4 clients, and IPv4 carried in IPv6 (mapped `::ffff:0:0/96` or NAT64 `64:ff9b::/96`), count per IPv4 address; other addresses in `::/64` count per address.

The generated kernel registers disposal with its application context, after HTTP drain and telemetry flush. Custom disposable throttles can join that lifecycle through `kernel.ownThrottle(throttle)`; generated SCIM routes do this. Direct kernel users without an application context call `kernel.dispose()`, and direct middleware users call `dispose()` themselves. Test reset functions use a lazy generation reset instead of retaining every middleware in a global registry.

Reproduce the controlled local cardinality probe with `bun scripts/probe-memory-throttle.ts`. On Bun 1.4.2/macOS, 100,000 distinct client identities and item paths admitted exactly 1,024 clients at a configured 1,024-bucket budget, retained 1,024 buckets (about 429 KB observed heap growth), and released every bucket on disposal. Sampled local p99 was about 0.006 ms; this isolated probe is not a throughput or production capacity promise. Regressions also exercise TTL backlog cleanup with at most 16 pruned entries per consume, retained hot lockouts at saturation, concurrent identities and separate application cleanup.

These identity and ownership changes are public behavior changes. Existing distributed throttles do not fall back to memory on a Redis outage. The legacy SCIM Redis gap was recorded in [framework issue #109](https://github.com/EyK-26/strata/issues/109); the distributed consumer correction below supersedes that implementation.

### Distributed throttle ownership and SCIM migration

API, login and SCIM Redis throttles now reuse the same atomic increment/expiry script and deadline-bounded consumer. SCIM uses its hashed credential plus the same application namespace, trusted token tenant, HTTP method and registered route identity; the canonical token-to-tenant lookup binds valid credentials even when throttling runs before SCIM authentication enters its RLS scope. Unrecognized credentials retain the surrounding/anonymous scope for pre-auth admission; it keeps its own fixed quota and JSON 429 contract. Malformed counters, unavailable Redis and command deadlines return the framework's secret-safe 503 with Retry-After, never a memory fallback. Handler errors remain business errors. SCIM accepts `commandTimeoutMs`, `redisClient` and `keyPrefix`, matching the shared consumer's injection and namespace contracts.

The consumer and distributed middleware expose idempotent `dispose()`. Disposal closes only an owned Redis connection, cancels pending admission immediately, and permanently prevents reconnects. Injected clients stay owned by the caller. Cancellation removes deadline timers and abort listeners; it cannot undo a command already received by Redis, so an uncertain attempt may still be counted, but never reaches the handler after disposal. A command failure resets an owned connection so a later request can retry with a fresh connection; it cannot revive a disposed consumer. The kernel now owns distributed API, registration and login throttles as well as local ones; generated SCIM routes already join this ownership boundary. Application close still follows HTTP drain, so handlers already admitted can finish before resources close.

**SCIM rolling deployment:** the default bucket namespace is now `scim-throttle:v2`. Old identity-only counters are not imported into tenant/method/route buckets, and limits are now per registered route and method rather than one credential-wide counter. This is a documented behavior change: mixed old/new replicas cannot enforce one shared SCIM window. Use a maintenance rollout or coordinated cutover with a consistent configuration across replicas. After retiring all old replicas, operators can remove the retired `APP_KEY_PREFIX:scim-throttle:*` keys using bounded SCAN/UNLINK maintenance, explicitly excluding `APP_KEY_PREFIX:scim-throttle:v2:*` (or the configured new prefix). Old immortal counters may otherwise remain; no application request scans Redis or silently deletes live quota state. No automatic migration resets current counters. Direct middleware/consumer users dispose their resources; injected Redis clients must be closed by their original owner.

## Trusted public tenancy and public-read admission

`kernel.wrapWebPublicRead(handler, { allowAnonymous: true })` and `kernel.wrapPublicRead(handler, { allowAnonymous: true })` explicitly admit public HTML/JSON reads. Omit the option to use the exact-string `FEATURE_PUBLIC_READS=true` default policy; set `allowAnonymous: false` to require authentication regardless of that default. JSON routes still compose the normal API group, and writes/admin routes retain their authentication, CSRF, ability and policy checks. Public-read admission does not authorize arbitrary business resources.

When tenancy is enabled, pass `publicTenancy` to `defineApp` in your generated app's `src/bootstrap/createApp.ts`. For example, supply an explicit map of approved hostnames to existing tenant IDs:

```typescript
const approvedDomains = new Map([
	['catalog.example.com', 1],
	['outlet.example.com', 2],
]);

const { bootstrapApp, createApp, createAppServer } = defineApp({
	...appDefinition,
	publicTenancy: {
		resolveTenantId: async (hostname) => approvedDomains.get(hostname) ?? null,
	},
});
```

The same `PublicTenancyOptions` contract supports an application-owned lookup service. In `defineApp`, HTTP admission and `CORE_PUBLIC_TENANCY_TOKEN` use the same configured resolver or production default. Apps using `createApplicationContext` directly pass the resolver as `http.publicTenancy`.

For per-boot configuration, pass a synchronous `createPublicTenancy({ environment, invoke })` factory to `defineApp`. It receives the validated boot environment and can capture `invoke` for later lookups in its returned `PublicTenancyOptions`. Call `invoke` from `resolveTenantId` when handling a request. An HTTP disconnect or a caller-supplied abort signal cancels the lookup. Outside HTTP, cancellation uses the caller-supplied signal and application lifecycle. Each boot captures its own resolver; proxy trust comes from that boot's `TRUSTED_PROXIES` and `TRUST_FORWARDED_HOST`. If the factory returns `undefined`, the boot uses the static `publicTenancy` object when supplied, then the ordinary environment defaults. When the factory supplies a resolver, that resolver handles every lookup for the boot.

The application owns the approved-domain directory, its uniqueness, administrative changes and persistence. The framework passes only a normalized hostname (case folded, IDNA encoded, one terminal dot removed, port omitted), validates the positive safe-integer identity, then uses the ordinary tenant resolver and RLS scope. Use the exported `normalizeTenantHostname` for domain storage. Unknown hosts or missing tenants return 403, with no default-tenant fallback. Resolver outages propagate through the normal error boundary and never select another tenant. Production/staging anonymous requests without a public resolver are denied, including login pages; single-tenant `TENANCY_DRIVER=none` retains its existing synthetic identity.

The native server records the immediate socket peer separately from the forwarded/client address. `X-Forwarded-Host` is believed only when `TRUST_FORWARDED_HOST=true` and the socket peer is listed in `TRUSTED_PROXIES` (addresses or CIDR ranges, maximum 128; the same list that names the client address). Listing a proxy for client addresses alone does not let it choose the host. Absent/unknown peers, `TRUSTED_PROXY_HOPS` and untrusted forwarded headers cannot affect selection. A trusted proxy must overwrite that header with a single original authority, reject unexpected public hosts at ingress, and restrict backend reachability. Comma-separated/malformed forwarded authorities fail closed. The `Forwarded` header is not a host-trust input. Custom transports must set `RequestMeta.ipAddress`, `RequestMeta.peerAddress` and `RequestMeta.forwardedHostTrusted` from their actual socket (`createProxyTrust` computes the first and last); never derive the peer from a header. Missing peer metadata never grants proxy trust. Unix socket transports can use a preserved direct Host without forwarded-host trust.

A configured host allowlist is checked for authenticated requests too. Persisted authenticated users retain account membership/tenant selection; the public resolver cannot move them to another tenant. Existing authenticated administrator overrides remain unchanged. SCIM retains its dedicated authenticated tenant selection. Domain selection is an anonymous scope, not account authorization or a source for signed URLs.

Without an explicit resolver, generated apps keep the production/staging default of mapping the `APP_URL` hostname to starter tenant 1 with no trusted proxy. An explicit resolver handles host selection in every environment. It includes the `APP_URL` hostname only if the application's lookup approves it. Keep `APP_URL` set to the app's canonical public URL for signed links and redirects. `CSRF_TARGET_ORIGIN` remains a separate single-origin setting. Approving a tenant hostname does not add it to the CSRF origin policy.

**Upgrade:** remove the former assumption that `FEATURE_PUBLIC_READS` enables guest `x-tenant-id`. Development tests that deliberately select guest tenants must opt into `TENANT_DEV_HEADERS=true`. Keep it false in production. Existing tenancy-enabled applications must add the public host binding before upgrading their production login/storefront deployment. Enabling public reads is now allowed by the secrets guard; it does not bypass the host resolver or authentication on other routes. No automatic domain table/migration, data rewrite or wildcard approval is performed.

### Shared tenant lookups across adapters

Set `defineApp({ resolveTenant })` to supply the same application-owned tenant lookup to SCIM and durable outbox delivery. Use the supplied database session and tenant ID. A missing tenant or an identity mismatch denies the operation. Ordinary HTTP authentication uses its existing metadata adapter. Reuse the application lookup there when it needs the same metadata.

Core tenant resolution and authenticated user-to-tenant lookup use typed repositories with bound identifiers. They support generated SQLite column-tenancy apps after SCIM releases a temporary bound connection, as well as Postgres/MySQL; they do not depend on a callable tagged-SQL pool. The disabled-tenancy synthetic context, missing-tenant result, identified-user RLS bypass and request scope policies are unchanged. A native generated SQLite HTTP regression repeatedly alternates two SCIM tokens, cross-tenant reads/writes, an unknown tenant token and ordinary Basic-authenticated requests. This does not change arbitrary raw tagged-SQL support in application adapters or add database-enforced isolation to SQLite.

### Development identities without account tables

`GuestGuard` marks an enabled local header identity with the trusted `guest` credential source. Tenant middleware applies the same approved-host/development-tenant-header policy used for an account-free principal; it does not query `users` for that identity. `TENANT_DEV_HEADERS=true` is still required for local anonymous/development `x-tenant-id` selection. Otherwise local requests use the default tenant or an approved host. In production/staging, missing or unknown host mappings fail closed; a development identity's role does not grant a tenant-header override. The ordinary `GuestGuard` production refusal remains in effect.

Session, bearer, Basic and legacy persisted identities still resolve membership through the account directory/table path. An unavailable membership database is an error, never a reason to fall back to the default tenant.

Column tenancy supplies application context rather than database-enforced isolation. Application resource queries must constrain their tenant column through the ORM, for example `Note.query().where({ tenant_id: currentTenantId() }).get()`. Postgres RLS also enforces the selected scope on its transaction connection. Choosing a column predicate and authorization policy for a business resource remains part of that resource's implementation.

The generated header-tenancy acceptance creates two actual tenants through the published repository/model APIs on SQLite, MySQL and Postgres column mode plus restricted-role Postgres RLS. It proves account tables are absent, default/header selection follows the explicit dev flag, scoped ORM responses isolate the two datasets, and disabling header auth refuses the request. Policy regressions also retain production/staging host refusal and persisted membership lookup failures.

The complete auth manager must preserve that `guest` source even when `GuestGuard` is registered under a named/default guard. Treating it as a session would incorrectly restore the persisted-account lookup. Account-free generated apps also exercise real protected writes through the published `requireUser` contract; the explicit local non-cookie proof follows the development-only CSRF policy in [AUTH.md](AUTH.md), without weakening production, anonymous or cookie checks.
