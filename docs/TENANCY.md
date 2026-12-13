# Tenancy and row-level security

Choose `--tenancy=none` or `--tenancy=rls` when creating an app. The starter records this choice in `src/config/app.ts`.

| Driver | What it does                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `none` | No `tenant` table. Middleware still sets an async-local default tenant (`id` 1). It does not query `tenant` or run `SET LOCAL`. |
| `rls`  | A tenant table and PostgreSQL row-level security. The query transaction sets `app.tenant_id` on its connection.                 |

The starter defaults to `none` with `--yes`. When configuring core directly, set `TENANCY_DRIVER` explicitly. The core default is `rls`.

HTTP handlers and jobs run inside an owned execution. Use
`policy.run(database, { kind: "tenant", tenantId }, work)` with its selected
database session. The tenant scope lasts for the transaction. A nested scope
restores the previous settings when it finishes.

## PostgreSQL connections for RLS

Use separate logins for request traffic, cross-tenant operations and schema changes.

| Setting                              | Purpose                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL` or `APP_DATABASE_URL` | Ordinary requests, event publication and tenant listeners. Use a restricted login with `NOSUPERUSER NOBYPASSRLS`.                                       |
| `OPERATIONS_DATABASE_URL`            | Tenant discovery, outbox coordination, audit export and explicit operator commands. Use a distinct `NOSUPERUSER BYPASSRLS` login for the same database. |
| `MIGRATION_DATABASE_URL`             | Schema creation, migrations and local provisioning. Keep this credential out of application processes.                                                  |

RLS apps require the operations URL. Leave it unset for other tenancy modes.
In development the generated Compose initializer creates the operations role.
For other deployments provision it before startup. Grant connection and schema
usage, DML on the required tables, and usage and select on the corresponding
sequences. Apply equivalent default privileges for objects created by migrations.
Keep schema ownership and administrative privileges separate. The ordinary login
must have no membership path into an elevated role.

A command boot exposes `app.operations` for explicitly authorized system work.
Ordinary application code uses `app.invoke`. HTTP handlers and workers have no
public operations invocation. A tenant-scoped job uses the ordinary connection
even if a system process scheduled it.

## Generated applications

With `--tenancy=rls` the generated schema creates a tenant directory and
`users.tenant_id`. The development seed creates the default tenant. Generated
user and credential tables enable and force row-level security. Add a tenant key
and a policy to each tenant-owned application table. The framework checks the
live login when it opens the runtime pool. Health checks read schema readiness
without returning tenant data.

## Authentication before tenant resolution

The framework resolves the credential before it can establish a tenant. The
authentication directory uses an identifier-scoped lookup for the relevant
session, token or account. It then loads the user by ID. Keep the explicit
identifier predicates on those queries.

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
- A scoped job dispatched without a tenant fails and is recorded as a failed job. A bare `SyncQueue` has no database or tenant and refuses to dispatch scoped jobs.
- Like `runWithTenantDatabase`, it needs PostgreSQL row-level security (`tenancy: 'rls'`).

Webhook dispatch jobs require `tenantId` and scope lookup and delivery to that tenant. Blocked outbound URLs (`assertSafeOutboundUrl`) are recorded and do not fail the originating model write.

Owned session transactions defer after-commit repository/model effects until durability. A throw drops those events. Re-entering a same-tenant scope on an active connection uses a SQL savepoint and restores the outer tenant, bypass, and bypass-identifier settings. Switching tenants inside an active transaction is rejected. Await sibling scopes sequentially. An exception converted to an HTTP error response by framework error handling rolls the open transaction or savepoint back; a normal 4xx return does not. See [DATABASE.md](./DATABASE.md) and [INTEGRATIONS.md](./INTEGRATIONS.md#outbound-webhooks).

## Tenant context shape

`TenantContext` is `{ id, slug, metadata? }`. It has no index signature: put application
fields (plan, region, locale) in `metadata`, which your `resolveTenant` fills from the
tenant row. HTTP keeps only these three fields when it snapshots the resolved tenant.

## Tenant-scoped cache

When RLS is enabled, the cache is partitioned by tenant by default. A `tenancy: 'none'` application keeps one shared cache: HTTP runs as its single tenant while commands and jobs run outside it, and partitions would hide their invalidations from each other. `createCacheStore` wraps every driver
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

The memory throttle store uses a fixed window for each scope and window length. Each pair retains up to 10,000 hashed identity buckets by default (`maxBuckets`, configurable from 1 to 1,000,000). Each attempt prunes up to 32 expired buckets (`pruneBatchSize`, from 1 to 1024) plus its own expired entry. Expiry uses a monotonic clock. The store needs no background timer. Windows must be finite, non-negative and at most 2,147,483,647 milliseconds.

A full store rejects new identities with the framework's 503/Retry-After response, except for the kernel's API limit: there, later identities share one overflow bucket per limit, sized for `overflowIdentities` identities (default 100), and past 1,024 distinct limits per window it answers 503. Login, registration and SCIM never overflow, so a flood of identities cannot raise the attempts allowed against one account. Existing identities keep their counters, including lockouts: eviction of live buckets would allow identity flooding to reset those limits. Bounds apply per scope (API, login, registration, or a custom `keyPrefix`) and window length within a store, at most 64 such pairs per store; a middleware with its own store has its own bounds. Expose `stats()` for retained bucket count, last bounded pruning batch and disposal state; call `dispose()` to clear owned state and reject subsequent use. These stores remain local to one process and do not provide cross-replica rate limits.

Local and Redis throttles group attempts by application namespace, tenant, method, registered route and trusted identity. Unknown paths share `__unmatched__`. Login attempts also use normalized email. SCIM uses a hash of the presented bearer token, falling back to the client address when the token is absent.

### One throttle store per application

HTTP kernels in one application share a throttle store. The application opens it on first use and closes it at shutdown. Set `REDIS_URL` to share limits across replicas. Without Redis the application uses one bounded memory store. API, login, registration and SCIM limits have separate scopes within the store. A standalone kernel owns its own store.

A throttled route counts each request once. The kernel applies the API limit after authentication and tenant selection and before the business invocation opens its transaction, so a refused request does no tenant work and the quota policy sees the request's tenant. API routes declared through `kernel.route(handler)` (or `{ surface: "api" }`), `kernel.routes(map)` and API module routes are throttled; nesting them does not count a request twice. All routes retain CSRF protection unless explicitly exempted. Standalone `throttle: "login"` or `throttle: "register"` uses its credential quota; a surrounding API route or API module also applies the API quota. IPv6 clients count per /64 prefix. IPv4 clients, and IPv4 carried in IPv6 (mapped `::ffff:0:0/96` or NAT64 `64:ff9b::/96`), count per IPv4 address; other addresses in `::/64` count per address.

The generated kernel registers disposal with its application context, after HTTP drain and telemetry flush. Custom disposable throttles can join that lifecycle through `kernel.ownThrottle(throttle)`. Generated SCIM routes use `kernel.scimThrottle()` for registration. Direct kernel users without an application context call `kernel.dispose()`, and direct middleware users call `dispose()` themselves.

Distributed throttles do not fall back to memory during a Redis outage.

### Distributed throttle ownership

Redis throttles use one atomic increment and expiry operation. The SCIM limiter looks up a valid token’s tenant before authentication enters its RLS scope. Unrecognized credentials use the surrounding or anonymous scope. SCIM has a separate quota and returns JSON with status 429 at the limit. Malformed counters, connection failures and command timeouts return 503 with `Retry-After`.

For standalone SCIM middleware, `createScimThrottleMiddleware()` accepts `commandTimeoutMs`, `redisClient` and `keyPrefix`. You can also supply an existing `store`. Disposing the middleware leaves an injected store or client open for its owner to close. When the application shuts down, it drains admitted HTTP requests before closing its resources.

Use the same application namespace and bucket configuration on every replica. The default SCIM key prefix is `scim-throttle`.

## Trusted public tenancy and public-read admission

`kernel.route(handler, { surface: "web", auth: "public-read", allowAnonymous: true })` and `kernel.route(handler, { auth: "public-read", allowAnonymous: true })` explicitly admit public HTML/JSON reads. Omit the option to use the exact-string `FEATURE_PUBLIC_READS=true` default policy; set `allowAnonymous: false` to require authentication regardless of that default. JSON routes still compose the normal API group, and writes/admin routes retain their authentication, CSRF, ability and policy checks. Public-read admission does not authorize arbitrary business resources.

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

Core tenant and account lookups use typed repositories with bound identifiers. Under RLS, keep tenant-specific work on the database session supplied to the request or job.

### Development identities without account tables

`GuestGuard` marks an enabled local header identity with the trusted `guest` credential source. Tenant middleware applies the same approved-host/development-tenant-header policy used for an account-free principal; it does not query `users` for that identity. `TENANT_DEV_HEADERS=true` is still required for local anonymous/development `x-tenant-id` selection. Otherwise local requests use the default tenant or an approved host. In production/staging, missing or unknown host mappings fail closed; a development identity's role does not grant a tenant-header override. The ordinary `GuestGuard` production refusal remains in effect.

Session, bearer and Basic identities resolve membership through the account directory. An unavailable membership database is an error. Never fall back to the default tenant.

For tenant-owned resources, set ownership from the request’s tenant context and define a policy for each permitted action. Use [the RLS module generator](BUILDING-APPS.md) to create the table policies and model together.

When registering `GuestGuard` under a named or default guard, preserve its `guest` credential source so that account-free development requests use the right lookup path. See [authentication](AUTH.md) for CSRF behavior.
