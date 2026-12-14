# Upgrading

Each section lists what changes for an existing application and what to do about it.
Read every section between your current version and the target before deploying.

## 6.x → 7.0

### Before deploying new workers

Add a nullable, unique delivery key to each failed-job table (including sync) before
starting workers or reading failures with the new packages. Fresh starters
include it. For an existing application, use a new migration and leave old
rows null.

```sql
ALTER TABLE failed_job ADD COLUMN delivery_key text UNIQUE;
```

Streams workers renew ownership before recording a terminal failure. A reclaim
uses the same key, so the first stored failure survives a lost acknowledgement.
Manual replay creates a new delivery. Keep handlers idempotent. The constraint
cannot prevent an external side effect from running twice.

After a confirmed commit, client cancellation no longer cancels the observer
batch. Callbacks share a 30-second cooperative deadline and remain subject to
application shutdown. Use the [outbox](QUEUES.md) for durable publication.

CLI workers use `SHUTDOWN_TIMEOUT_MS` even during boot. Custom coordinators
that resolve their owner lazily should supply an explicit `timeoutMs` for
that phase. Scheduler failures expose a frozen, non-enumerable `failedTasks`
list aligned with `AggregateError.errors`. A task can appear twice if both
execution and lease release fail. A failed Redis command is never replayed
automatically. Later tasks can open a fresh owned connection.

### Application configuration and APIs

- Revoke direct and indirect membership in superuser and `BYPASSRLS` roles
  from application roles, even with `NOINHERIT`. Custom role inspectors must
  report `has_privileged_membership` as a boolean. Missing evidence fails startup.
- `testEnvironment` selects the supported `array` cache driver. Replace any
  overrides that still use the invalid `memory` name.
- In existing starters, use `deliverPasswordResetMail(services.mail, message)`
  from `@getstrata/bootstrap/auth/accountWorkflows` in the post-commit reset
  callback only. Keep verification and transaction errors visible. See the
  [authentication guide](AUTH.md) for the response contract for
  known and unknown accounts during a mail outage. Monitor delivery errors
  separately. A successful response does not guarantee delivery.

- Start new models with `defineModel`. Import the advanced `createModel` factory
  from `@getstrata/core/database/model`. It has left the root entry point.
- Use `resolveAbilitiesForRole` from `@getstrata/core/auth/abilityCatalog`
  for default grants. Unknown roles have none. Replace `PLATFORM_ADMIN_ABILITIES`
  with explicit application permissions. Admin does not imply a wildcard.
  Configure [module grants and policies](GENERATORS.md) for reads and writes.
- Supply an event to `make:listener`, for example
  `bun strata make:listener NotifyBuyer orders.created`. Check imports for
  newly generated job files such as `SendInvoiceJob.ts`.
- Replace `createAppQueue` with `createProductionQueue(driver, { redisUrl, failedJobs, registry })`.
  Replace `countPendingQueueJobs` with `(await readRedisQueueDepth(redisUrl, queueKeys)).total`
  from `@getstrata/core/queue/queueMetrics`. Pass your boot
  environment to tenancy helpers and explicit queue keys to standalone Redis
  clients when using a custom namespace.
- Application queue dispatch inside an owned transaction runs after commit. Use
  `{ immediate: true }` only for work that may survive rollback. A publication
  failure after commit cannot undo SQL. Use a transactional outbox for durable
  delivery. Signed tenant jobs should use `context.withTenantDatabase` for short
  transactions. See [queues](QUEUES.md) for the full execution contract.
- Await queue dispatch inside its transaction. Late registration rejects with
  `DATABASE_TRANSACTION_FINISHED`. All remaining post-commit callbacks are
  attempted after a failure. When you catch `DATABASE_POST_COMMIT_FAILED`,
  inspect `error.failedObservers` for one-based positions and private causes. Multiple failures
  have an `AggregateError` cause. Do not retry committed database work.
- For webhook POSTs, set `csrf: 'exempt'` on the individual `kernel.route`
  declaration and verify the provider's signature before processing the body.
  A path alone grants no exemption. Keep CSRF enabled for browser actions.
  See [authentication](AUTH.md) for the cookie, token and Origin requirements.
- New non-RLS modules follow model naming. For example, `make:module BlogPost`
  uses `blog_posts` for storage and `blog-posts` for URLs. Map existing tables
  explicitly or rename them in a migration before adopting regenerated code.
- An inspector returning a PostgreSQL role must include the boolean
  `owns_rls_tables`, including indirect ownership through role membership.
  Missing or malformed ownership evidence now fails validation.

Use `defineApp` to assemble applications. Replace `createRouteKernel` with
`createHttpKernel` from `@getstrata/bootstrap/httpKernel`. Use the generated
credential flow for login. The standalone login throttle middleware factories
are removed. Low-level identity parsers remain on the
`@getstrata/core/http/loginThrottleMiddleware` subpath.

Choose explicit event names for `EventBus` and use model listeners for model
lifecycle events. The unused `modelEventName` formatter was removed. Replace
`sqlTimestamp(date)` with `dialectFor('pgsql').timestampValue(date)`.

Remove the `scim` option from `defineApp`. Configure SCIM through the selected
authentication integration and `FEATURE_SCIM`. Remove unused `FEATURE_SEARCH`,
`FEATURE_WEBHOOKS` and `FEATURE_AUDIT_LOG` settings. They never activated
runtime behavior. See [integrations](INTEGRATIONS.md) for webhook and audit export setup.

Application handlers receive a selected database session. If you maintain a
database adapter, import `createBunSqlPool` from `@getstrata/core/database/bunSql`
and `createDatabaseConnection` from `@getstrata/core/database/connection`.
The advanced `getActiveDatabaseConnection`, `hasActiveDatabaseConnection` and
`runWithDatabaseConnection` helpers live in `@getstrata/core/database/connectionContext`.
These five functions have left the core root export.

Remove `--auth` from starter commands. Use the default React starter for browser
sessions, add `--api-tokens` for external clients, or select `--frontend=api`
for an API with opaque bearer tokens. Configure JWT explicitly when needed.
Development identity headers are no longer a starter option.

In React projects with API tokens, move token clients to `POST /api/v1/auth/tokens`.
The JSON login at `POST /api/v1/auth/login` creates a session and returns
`{ ok: true }`. Token issuance requires its own credentials and creates no
session. API-only projects keep `POST /api/v1/auth/login` for token issuance.

New opaque tokens expire after 30 days when a local project leaves
`API_TOKEN_DEFAULT_EXPIRY_DAYS` blank. Production still requires an explicit
positive lifetime. Issue fresh named tokens with explicit abilities.

Generated apps now include `src/config/auth.ts`. MFA and verification are on
by default and public registration starts closed. Set `FEATURE_REGISTRATION=true`
to admit public signups. Configure mail and MFA keys before provisioning
administrators. New passwords use Bun's Argon2id implementation.

Start with a fresh 7.0 schema. PostgreSQL sessions track idle and absolute
expiry. RLS applications use active workspace memberships and bind opaque
tokens to one workspace. Map named abilities in `workspaceGrants` and use
the current organization role for tenant policies. Replace checks for a
platform administrator with explicit workspace authorization. For delayed
user actions sign the queue identity and call `runWorkspaceAction`. See [tenancy](TENANCY.md) and [authentication](AUTH.md).
The [capability installers](STARTER.md#add-capabilities-to-a-generated-app)
target current generated projects. They do not migrate 6.x applications.

Keep failed-job IDs as returned. A PostgreSQL `BIGSERIAL` identity can be decimal
text. Converting it to a JavaScript number can select the wrong job. Review code
that calculates with [aggregate results](DATABASE.md#postgresql-aggregates).
Counts are checked safe integers. Preserve decimal strings from sums and averages
when exact arithmetic matters.

Fixture URLs require a login and remote fixture URLs require a password.
A connection URL with a login and no password requests passwordless access.
Include credentials explicitly for password-authenticated servers.

HTTP counters now belong to each application. Replace imports of `prometheusRegistry`
with an explicitly owned `new PrometheusRegistry()` and pass it to
`createMetricsMiddleware(registry)` and `createMetricsRoutes({ registry })`.
`defineApp` wires this automatically. Create a `Schedule` and pass it to
`runDueScheduledTasks`; `appSchedule` and its implicit default are removed.

Process-wide DNS, throttle-reset and SAML-loader controls are removed from the testing
entrypoint. Inject `lookup` into `safeFetch`/outbound URL options, GitHub OAuth options
or the OIDC network policy; returned addresses still pass the normal production checks.
Inject `loadNodeSaml` into a SAML provider and `now` into a memory throttle for
deterministic isolated tests. Context propagation stores retain their existing behavior.

The unused `AdminResourceRegistry` and its subpath are removed. Live cache/mail bindings,
admin value formatting and discovery remain available. Retired application-local
`config/features` helpers are replaced by the application's captured environment and
feature declaration. MIME parsing now shares one normalizer; blank upload types still
become `application/octet-stream` at the upload boundary. Mail and error-page escaping
uses Bun's native HTML escaping, including apostrophes.

### Import low-level helpers from their owning modules

Application code can still use the package roots for models, policies, jobs
and request helpers. For adapter code, move these imports from `@getstrata/core`
to the listed subpaths. For a stable Redis namespace, capture
`appKeyPrefix(environment)` at startup. The standalone `namespacedRedisKey`
helper reads the current process environment.

| Former root exports                                                                                                                                                                                            | Import path                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `authContext`                                                                                                                                                                                                  | `@getstrata/core/auth/authContext`           |
| `membershipContext`                                                                                                                                                                                            | `@getstrata/core/auth/membershipContext`     |
| `requestMetaContext`                                                                                                                                                                                           | `@getstrata/core/http/requestMetaContext`    |
| `tenantContext`                                                                                                                                                                                                | `@getstrata/core/tenant/tenantContext`       |
| `traceContextStorage`                                                                                                                                                                                          | `@getstrata/core/tracing/traceContext`       |
| `createScimAuthMiddleware`                                                                                                                                                                                     | `@getstrata/core/auth/scimAuthMiddleware`    |
| `namespacedRedisKey`, `otelServiceName`, `sdkClientClassName`, `siemEventType`, `smtpEhloHost`                                                                                                                 | `@getstrata/core/runtime/appKeyPrefix`       |
| `buildAdvancedWhereClause`, `buildJoinClause`, `buildOrderByClause`, `buildQueryWhereClause`, `buildWhereClause`, `parseQualifiedColumn`, `qualifyColumn`, `resolveQualifiedColumn`, `resolveSoftDeleteColumn` | `@getstrata/core/database/query`             |
| `lifecycleEnvSchema`, `shutdownTimeoutWithMargin`                                                                                                                                                              | `@getstrata/core/lifecycle/gracefulShutdown` |
| `schedulerEnvSchema`                                                                                                                                                                                           | `@getstrata/core/scheduler/schedule`         |
| `storageEnvSchema`, `snapshotStorageConfig`                                                                                                                                                                    | `@getstrata/core/storage/storage`            |
| `snapshotSmtpConfig`, `buildSmtpPayload`                                                                                                                                                                       | `@getstrata/core/mail/mailer`                |
| `generatedRlsBootstrapSql`, `RLS_HELPER_SQL`                                                                                                                                                                   | `@getstrata/core/tenant/enableTenantRls`     |

For new SCIM code use `createScimAuthenticator` from the same subpath.
In `@getstrata/bootstrap`, replace `checkDatabase` with `pingDatabase` and
`CORE_QUEUE_TOKEN` with `APPLICATION_QUEUE`. The previous names remain
available from `@getstrata/bootstrap/health` and `@getstrata/bootstrap/config`,
respectively.

### Browser credentials, links and encryption

Production browser cookies now use the `__Host-` prefix with Secure and Path=/. Use HTTPS,
omit Domain, and update any proxy or client that names these cookies directly. Sessions,
form tokens and state use purpose-specific keys. Sign in again, reload open forms, restart
pending logins and reissue signed links. Replace `signedUrl` with `temporarySignedUrl`
and an explicit positive lifetime in seconds. SAML bearer validity including clock skew
must fit the one-hour replay window.

MFA and encrypted fields require a version 2 `KMS_ENCRYPTION_KEYRING`. Use a separate
lookup key and keep it stable when rotating encryption keys. See [key rotation](ENCRYPTION-ROTATION.md).
The starter generates private local keys for MFA. Provision separate values in each deployment.

### PostgreSQL roles and runtime

For PostgreSQL RLS, configure a distinct `OPERATIONS_DATABASE_URL` alongside the
restricted request login. Keep `MIGRATION_DATABASE_URL` for schema commands.
Replace unbounded database policies in trusted maintenance commands with a command
boot's operations invocation. Recreate tenant policies using the current schema
helpers. See [tenancy and database roles](TENANCY.md#postgresql-connections-for-rls).

Set `FRONTEND_MODE=react` for server-rendered pages or `FRONTEND_MODE=api` for a JSON API.
Remove `SPA_PREFIX` and the separate frontend build. For an HTML app, copy the React
dependencies, layout and `resources/js/render.tsx` from a new starter. Pass `renderPage`
to `defineApp`, convert templates to TSX pages under `resources/js/Pages` and use
`views.render()` in controllers. Review cookie routes in your app before enabling them.

Use PostgreSQL and start fresh queue namespaces for 7.0. Set `QUEUE_DRIVER=redis`
with `REDIS_URL` for background work, or `sync` for inline execution. Remove
`QUEUE_REDIS_TRANSPORT`. Redis Lists, list conversion and the `async` driver have
been removed. Drain outstanding work with the old application before switching.

PostgreSQL migrations now run one transaction per migration and take an advisory
lock before checking the applied history. A failed migration rolls back its own
schema and history changes. Earlier successful migrations stay applied.
`schema.create` reports an existing table as a conflict. Check the schema before
retrying. `migrate:status` also lists applied migrations with missing files.

For a large table, use `table.index(['account_id'], { concurrently: true })`
inside a migration declared with `transactional: false`. This applies to both
directions. Run it on a standalone connection with `reserve()`. A session lock
still serializes the operation, but PostgreSQL cannot undo completed statements
if a later statement fails. Check for invalid or partial indexes before retrying.

Size the PostgreSQL pool for concurrent transactions. Each active tenant
transaction holds a connection until the request finishes. `DB_POOL_MAX` defaults
to 5. All timeouts use seconds. `DATABASE_POOL_TIMEOUT` limits the wait for a
pooled connection (10) and leaves running statements alone. `DB_CONNECTION_TIMEOUT`
controls new connections (10), `DB_POOL_IDLE_TIMEOUT` idle connections (30), and
`DB_POOL_MAX_LIFETIME` the maximum age of a connection (3600).

7.0 changes how a tenant travels with an execution. Envelopes now name the tenant by id
only, and every entry point resolves the full tenant itself. Applications that pass a
whole tenant object into `app.run`, `invoke` or a queue handoff, or that read custom
fields straight off `TenantContext`, need the changes below.

### Execution envelopes carry only the tenant id

- **`ExecutionEnvelope.tenant` is a `TenantRef`: `{ id: number }`.** The id must be a
  positive integer. Any other field throws `Unknown execution data field.`, and a missing,
  non-integer or non-positive id throws
  `Execution tenant requires a positive integer id.` Before, any config-shaped object was
  accepted and copied.

  ```ts
  // 6.x
  await app.run({ kind: 'command', tenant }, work);
  // 7.0
  await app.run({ kind: 'command', tenant: { id: tenant.id } }, work);
  ```

- **`ExecutionTenant` is removed.** Use `TenantRef` (exported from the framework entry
  point) for envelope tenants and `TenantContext` for resolved ones.
- `ExecutionContext.tenant` is the same `{ id }`. HTTP envelopes no longer include the
  slug, and outbox deliveries no longer copy the resolved tenant into the envelope.

### Queue jobs resolve their tenant

- **A job whose verified handoff names a tenant resolves it before the attempt.** The
  framework calls the application's `resolveTenant` (the `defineApp` option, or the
  built-in `tenant` table lookup) as a privileged read, then runs the job inside the
  resolved `TenantContext`. `JobContext.tenant` is that `TenantContext`, with `slug` and
  `metadata`, not just the id.
- **A tenant that cannot be established fails the attempt before the job is constructed.**
  The outcome depends on why. Every case ends acknowledged or recorded, never left on the
  queue for lease redelivery.
  - **Permanent: recorded as a failed job at once, without retries.** The row is missing,
    the resolver answers for a different id or returns something that is not a tenant
    (`{ id, slug, metadata? }`), or the queue services have no resolver. The error is
    `Queue job tenant could not be resolved.` (or
    `Queue jobs with a tenant require a tenant resolver.`).
  - **Also permanent: an answer that cannot be copied.** The framework copies the resolver's
    answer (next points), which reads its properties and structurally clones `metadata`. A
    property getter that throws, or metadata holding values `structuredClone` rejects (such
    as functions), fails with `Queue job tenant is unusable: <reason>`, with the original
    error as `cause`.
  - **Temporary: retried within the queue's retry policy (`QUEUE_MAX_ATTEMPTS`,
    `QUEUE_BACKOFF_MS`), then recorded.** This is the case when the resolver throws, for
    example because the database is unavailable. The error is
    `Queue job tenant lookup failed: <reason>`. The job's own `maxAttempts` and `backoffMs`
    do not apply, because the job is never constructed.
  - All of these are `QueueJobTenantError`s (`code: 'QUEUE_JOB_TENANT_UNRESOLVED'`), with a
    `permanent` flag. Import the class from `@getstrata/core` or
    `@getstrata/core/queue/jobTenantError`; both are the same class.
- **Each tenant-bearing job attempt does one tenant lookup** (a privileged primary-key read
  of the tenant row, or whatever your `resolveTenant` does) before it runs. Jobs without a
  tenant do no lookup. If tenant jobs are a hot path, measure the cost and make
  `resolveTenant` cheap, for example with an application-level cache. The framework snapshots
  whatever the resolver returns (next point), so caching resolver results is safe.
- **Jobs and outbox listeners run as a frozen copy of the resolved tenant**, as HTTP
  requests already did. The copy holds `id`, `slug` and a structurally cloned `metadata`.
  Changing the object your resolver returned, for example a cached one, does not change the
  tenant of work that is already running. `currentTenant()` in a job or listener is
  therefore not the resolver's object; compare tenants by `id`.
- `runWithTenantDatabase(database, policy, tenant, work)` now takes a `TenantContext`.
  Commands supply a trusted, resolved tenant. Tenant-signed jobs no longer receive
  an unscoped session. Use `context.withTenantDatabase(work)` for a short transaction
  or `tenantScope = 'database'` for an atomic attempt. Inline system jobs now use the
  application-wide cache partition even when dispatched by a tenant job.

### Drain signed jobs before switching to 7.0

Producers sign version 2 handoffs. Workers accept tenant references containing only an
integer `id` and resolve current tenant data before execution. Version 1 handoffs are
rejected, including delayed jobs, scheduled retries and failed-job replays. Finish those
jobs on the prior release or dispatch them again from their source.

### Redis Streams quarantine

Strata 7 cannot read pre-7 quarantine lists. Stop the old workers and
export each Redis list you need to retain before switching versions. Use
`redis-cli TYPE <key>` to confirm the list type and `LRANGE <key> 0 99`
to inspect the first page. Keep a protected Redis backup for recovery.
Do not feed raw list entries into the new stream.

Workers handle queued messages in this order.

- **A message that is not a queue envelope is quarantined as `QUEUE_ENVELOPE_INVALID`**:
  malformed JSON, unknown fields or wrong field types.
- **A message whose handoff fails verification is quarantined as `QUEUE_HANDOFF_INVALID`**:
  missing where one is required, tampered, sealed with another key or audience, or present
  where the worker has no verifier.
- **A cancellable Streams job whose id cannot address its cancellation state is
  quarantined as `QUEUE_CONTROL_INVALID`.**
- **A verified job that this worker does not know is recorded as a failed job under its own
  name**, once and without retries, with `Unknown job "<name>".` Its tenant is resolved
  first, like any other job. Before, the list worker quarantined it and the Streams worker
  recorded a `queue.invalid-envelope` row holding the raw message, which `queue:retry` could
  not run. Now `queue:retry <id>` runs it once a release that registers the job is
  deployed. This happens when a producer dispatches a new job before the workers are
  upgraded, so deploy workers first or retry afterwards.

Quarantine never writes a failed job, so an untrusted message can never be retried.

- **Quarantine has commands.** `strata queue:quarantined [limit]` lists the newest messages
  of each priority with their id, reason, time and a preview.
  `strata queue:forget-quarantined <id>` deletes one, and `strata queue:flush-quarantined`
  deletes them all. They read `REDIS_URL`. In code, use
  `createRedisQueueQuarantine({ redisUrl })` from `@getstrata/core` or
  `@getstrata/core/queue/queueQuarantine`. There is deliberately no replay: dispatch the
  work again from its source.
- Each `<queue>:stream:invalid` entry includes `sourceId`, `payload` and `reason`.
- **Remove old `queue.invalid-envelope` failed jobs.** The Streams worker no longer writes
  them, and they never could be retried. Review them with `queue:failed`, then delete them
  with `FailedJobService.delete(id)` or `queue:flush-failed`.
- **Fixed: Streams queue metrics failed once a message was quarantined.** The snapshot
  behind `collectQueueMetrics` counted the stream quarantine with `LLEN`, which Redis
  refuses for a stream (`WRONGTYPE`). It now uses `XLEN`. This affected every release since
  3.8.
- `parseQueueJobEnvelope(raw)` no longer takes a registry and no longer rejects a job name
  the registry does not know.
- `updateQueueReservation` and `updateStreamReservation` take `{ quarantine: reason }`
  instead of `'quarantine'`, so a quarantined message always stores its reason.

### Application-wide and tenant cache entries no longer share names

With tenant scoping on (`tenancy: 'rls'`), application-wide entries used to
be stored under their own key, and tenant entries under `tenant:<id>:<key>`. A global
write to `tenant:5:report` was therefore tenant 5's `report`. The same applied to global
tags spelling a tenant tag, the cross-tenant alias or a tenant's membership tag.
Application-wide keys and tags now live in their own `global:` namespace, so neither side
can reach the other. The Redis namespace is now `APP_KEY_PREFIX:cache:v5:`.
Entries have independent expiry times. Prefix and tag invalidations advance generations and
return `Promise<void>`. Use `redis.maxConcurrentLoads` to bound local loader work and
`redis.generationRetentionMs` for the physical lifetime of Redis entries without an explicit TTL.
The former metadata limits are removed. `maxEntries` applies to the array store.

- **Expect a cold cache after the upgrade.** Old entries are never read again; they expire
  by TTL, or you can remove `cache:v3:` and `cache:v4:` keys with the bounded SCAN procedure in
  [REDIS-CACHE.md](./REDIS-CACHE.md).
- **Don't run 6.x and 7.0 processes against the same cache.** Their invalidations
  wouldn't reach each other. Drain old HTTP and worker processes before starting new ones,
  as for any cache layout change.
- Applications with `tenancy: 'none'`, or `tenantScoped: false`, don't partition the cache.
  Their keys are unchanged; only the redis namespace version moves.
- A global `invalidate` or `invalidateByPrefix` now stays in the application-wide cache. A
  global `clear()` still removes everything, and a global tag flush still reaches every
  tenant's copies of that tag.

### Eager loads use the relation as it is when the query runs

`with*` eager loads (`withHasMany`, `withBelongsTo`, `withHasManyThrough`, …) took the
parent key when you registered the load, but loaded with the relation as it was when the
query ran. If you changed the relation object in between, children were loaded by the new
key and matched by the old one, so they silently came back empty. Both now come from the
relation snapshot taken when the query runs. Changes after the query starts don't affect
that run.

### Queue service construction takes options

Custom queue wiring needs these changes. Applications built with `defineApp` do not.

- `createSystemQueueServices(invoke, jobContext, handoff, systemJobs)` is now
  `createSystemQueueServices(invoke, { jobContext, handoff, systemJobs, resolveTenant })`.
  `resolveTenant` is `(id) => Promise<TenantContext | null>`. Pass one whenever a handoff
  can sign tenant identities.
- `createQueueServices` accepts the same optional `resolveTenant`.
- `createQueueProvider(env, handoff)` is now `createQueueProvider(env, { handoff, resolveTenant })`.
  Here `resolveTenant` takes `(database, id)`, like the `defineApp` option, and defaults to
  the built-in lookup.

### `TenantContext` has no index signature

`TenantContext` is `{ id: number; slug: string; metadata?: Readonly<Record<string, unknown>> }`.
The `[key: string]: unknown` index signature is gone, so `tenant.plan` no longer compiles.
Return extra fields from your `resolveTenant` under `metadata` and read them as
`tenant.metadata?.plan`. HTTP now copies only `id`, `slug` and `metadata` from the resolved
tenant, so other top-level fields are dropped even if your resolver returns them.

### Cache tags belong to the latest write

An entry's tags used to accumulate: each write, and each tagged `remember` that found the
key, added its tags to the ones already stored. They now belong to the write that stored
the current value, on every driver.

- **A write replaces the tags.** `put`, `forever` and the value a `remember` loads carry
  exactly the tags of that call. Flushing a tag that only an earlier value had no longer
  removes the new one.
- **A tagged `remember` is served only by a value that carries all its tags.** Otherwise it
  runs its loader and the result replaces the entry, tagged with this call's tags. Flushing
  any tag you passed still evicts what you received. On Redis, a cache hit no longer
  rewrites the stored entry.
- **Fixed:** a key rewritten with a different tag each time collected more tags than an
  entry may hold. On Redis, every later write and tagged `remember` on that key then failed
  with `Cache entries support at most 32 tags` until the entry expired, which a `forever`
  entry never does. Inside a tenant this happened at the 16th distinct tag.
- **The array driver enforces the Redis tag limits.** An entry may carry at most 32 tags of
  at most 1024 bytes each, and at most 15 inside a tenant. Calls over the limit are
  rejected with:

  ```text
  Cache entries support at most 32 tags of 1024 bytes each.
  Tenant-scoped cache entries support at most 15 tags (each tag is kept per tenant and across tenants); received N.
  ```

- `attachTags` is removed from `CacheStore` and the drivers. Pass the tags to the write
  instead: `cache.tags(...).put`, `.forever` or `.remember`.
- When concurrent `remember` calls for one key would give their shared fill more than 32
  tags, the caller that would exceed the limit runs its own loader and caches nothing,
  instead of failing.

**Action:** give every read of a key the same tags. A read with other tags now refills the
entry each time. If you relied on an earlier tag evicting a rewritten value, pass that tag
to the write. The stored entry format is unchanged, so this needs no cache migration.

### Jobs, guards, resources and storage have one class identity

`@getstrata/core/auth/jwtGuard`, `@getstrata/core/auth/basicAuthGuard`,
`@getstrata/core/http/resources` and `@getstrata/core/storage/storage` now re-export the
root bundle instead of carrying their own copies. A class from one of these subpaths is now
the same class as the root export.

- **Fixed:** a `JwtGuard` or `BasicAuthGuard` constructed from its subpath and passed to
  `AuthManager` had valid bearer or basic credentials rejected as invalid, because
  `AuthManager` checked the class against a different copy. It now authenticates.
- Mixing `JsonResource` or `StorageManager` from the root and from these subpaths now works:
  nested resources in a collection are serialised through `toArray()`, and
  `requireStreamingStorage` checks the manager's driver.
- `S3StorageDriver`, `createS3Client` and `resolveS3Config` are now also exported from
  `@getstrata/core`.
- `authUserFromJwt` is no longer exported from `@getstrata/core/auth/jwtGuard`. It was an
  internal helper; use `JwtGuard` itself.
- Importing these four subpaths now loads the root bundle, as `@getstrata/core/auth/guard`
  already did.
- **Fixed:** `Job` now ships from one module, `@getstrata/core/queue/job`, re-exported by
  `@getstrata/core` and `@getstrata/core/queue`. Job discovery recognises a job that
  declares `handle` as an arrow-function field by its `Job` base class. Such a job
  extending the root export used to be rejected because discovery compared it with the
  `@getstrata/core/queue` copy.

### Validation failures reject instead of throwing

These calls used to throw synchronously for some invalid input and now return a rejected
promise, like every other failure they report:

- `policy.run(...)` (the scoped database policy), `runWithTenantDatabase`,
  `runWithScopedTenantTransaction` and
  `runWithMigrationBypassForIdentifier`: a tenant mismatch, a session from another pool, a
  malformed policy, or a missing tenant or policy.
- `outbox.publish(...)` and `outbox.work(...)`: a foreign or expired session, malformed
  options, a tenant mismatch or an invalid `pollMs`.

Code that awaits the call needs no change. Code that catches the synchronous throw does:
a `try`/`catch` around a call that is not awaited, or `assert.throws(() => ...)` in tests.
Await the call, or use `await assert.rejects(promise)`. Bun's `expect(fn).toThrow()` also
passes for a rejected promise, but `await expect(promise).rejects.toThrow()` says what the
call does.

### Client request ids must be short tokens

An incoming `X-Request-Id` is reused only when it is 1 to 200 visible ASCII characters
other than `"` and `\`. Any other value, including an empty header or one with spaces or
non-ASCII characters, is replaced by a generated UUID, which is echoed in the response.
An empty header used to fail every kernel route with a 500.

### One API throttle per request and per application

- **`kernel.group('api')` no longer throttles.** It holds only CSRF protection. The API
  limit belongs to the route: `kernel.wrap('api', ...)`, `kernel.wrapApi(...)`,
  `kernel.wrapRouteMap(...)` and module routes apply it, once per request however deeply
  they nest. Code that built its own chain with `withMiddleware(...kernel.group('api'))`
  loses the limit: wrap the handler with `kernel.wrap('api', handler)` instead, or add
  `createThrottleMiddleware` yourself.
- **One store per application.** All kernels of an application, and its login and
  registration limits, count in one store (one Redis connection, or one bounded memory
  store) that closes with the application. Before, every login and registration route
  opened its own Redis connection, and with memory stores each kernel counted separately,
  so two kernels gave a client twice the limit. SCIM routes still hold their own throttle
  and connection; the credential limiter replaces them.
- **Refused requests do no business work.** The API limit is checked after authentication
  and tenant selection and before the business invocation; a 429 or 503 no longer opens a
  tenant transaction.
- **A full memory store no longer answers 503 to new API clients.** Past `maxBuckets`,
  new identities share one overflow bucket per limit sized for `overflowIdentities`
  identities (default 100, from 1 to 1,000,000). Login, registration and SCIM still answer
  503 when full: an overflow there would multiply the guesses allowed against one account.
  API, login and registration have separate bounds. Set `maxBuckets`, `pruneBatchSize` and
  `overflowIdentities` in code, through the response policy's `memoryThrottle` option;
  there is no environment variable. For your own middleware, opt in with
  `overflow: true` in the throttle policy. `ThrottleStore.attempt` takes a key and a
  `{ scope, maxAttempts, decaySeconds, overflow }` attempt.
- **IPv6 clients count per /64.** One subscriber holds a whole /64; counting each address
  gave them an unlimited supply of buckets. IPv4-mapped and NAT64 (`64:ff9b::/96`)
  addresses count as their IPv4 address. Counters keyed by the old per-address identity
  simply expire.
- **Throttle configuration is checked at boot.** An invalid `RATE_LIMIT_PER_MINUTE` or
  `memoryThrottle` option now fails when the kernel is built instead of on the first API
  request. A store that cannot answer (it throws, or the application is closing) refuses
  with 503.
- Invalid throttle policies now say which field is wrong (`maxAttempts` or
  `decaySeconds`) instead of "Invalid memory throttle limit."

### One proxy-trust policy for client addresses and forwarded hosts

- **`TRUST_FORWARDED_FOR` is removed.** It believed `X-Forwarded-For` from any peer, so a
  client that reached the app directly, or wrote its own entries, chose the address that
  throttles, logs, sessions and security events recorded. Name the proxies instead:
  - `TRUSTED_PROXIES=10.0.0.0/8,2001:db8::/32`: addresses or CIDR ranges, at most 128.
    `/0` is rejected.
  - Or `TRUSTED_PROXY_HOPS=1` when the proxies have no stable addresses: the number of
    proxies in front of the app, at most 16. Use it only when the app cannot be reached
    except through those proxies; a client that reaches it directly picks its own
    address.

  Set one, not both. An application that still sets `TRUST_FORWARDED_FOR=true` without
  either fails at startup with a message naming them.

- **The client address is resolved once, at the web server.**
  - `X-Forwarded-For` is read from the right. Starting at the socket peer, each trusted
    proxy hands over to the entry on its left, and the first address that is not a trusted
    proxy is the client. In hop mode exactly that many proxies hand over.
  - A malformed entry stops the walk at the last trusted address.
  - `X-Real-IP` is no longer read.
  - The server stores the result in `RequestMeta.ipAddress` for every request, including
    routes outside the HTTP kernel; nothing later replaces it. Before, the request-logging
    middleware replaced it inside kernel routes, so sessions and security events recorded
    whatever `X-Forwarded-For` chose when trust was on.
  - The stored format of these values does not change.
- **Forwarded hosts need their own opt-in.** `PublicTenancyOptions.trustedProxyAddresses`
  is removed.
  - `X-Forwarded-Host` selects the tenant only when `TRUST_FORWARDED_HOST=true` and the
    socket peer is in `TRUSTED_PROXIES`.
  - To keep forwarded-host selection, move the addresses you listed in
    `trustedProxyAddresses` into `TRUSTED_PROXIES` (CIDR ranges are now accepted) and set
    `TRUST_FORWARDED_HOST=true`.
  - Turn it on only for proxies that overwrite or strip the header: many load balancers
    pass a client's `X-Forwarded-Host` through unchanged.
  - Hop mode cannot trust forwarded hosts, because a count does not prove the peer is a
    proxy.
- **Custom transports** set `RequestMeta.ipAddress`, `peerAddress` and
  `forwardedHostTrusted` from their own socket. `createProxyTrust(...).clientAddress` and
  `trustsForwardedHost` compute them.
- **API changes:**
  - `readClientIp()` takes no arguments and returns the resolved address.
  - Removed: `trustForwardedFor`, `isPrivateAddress`, the `trustForwardedFor` field of
    the HTTP response policy and of `AuthRuntimeConfig`, the `trustForwardedFor` options
    of the throttle, login and SCIM middleware, and the argument of
    `createRequestLoggingMiddleware()`.
  - `resolveThrottleIdentity()` and `resolveLoginIdentity()` take no arguments.
    `resolveScimIdentity(request)` takes only the request.
  - The sixth argument of `convertAppRoutesToBunRoutes` is no longer a validation
    callback; routes converted directly trust no proxy.
  - The policy is available as `createProxyTrust`, `proxyTrustFromEnvironment` and
    `NO_PROXY_TRUST` from `@getstrata/core/http/proxyTrust`.
- **Generated apps:** delete the `trustForwardedFor: services.config.trustForwardedFor`
  line from `wrapScim` (the field no longer exists), and replace `TRUST_FORWARDED_FOR` in
  your environment files.

### Run the CLI with `bun strata`

Documentation, generated READMEs and `AGENTS.md` now say `bun strata <command>` instead of
`bunx strata <command>`. Before `bun install`, or outside the application directory,
`bunx strata` downloads and runs an unrelated npm package named `strata`; `bun strata`
runs only the application's own CLI. Replace `bunx strata` in your scripts, CI steps and
agent instructions.

### An unset `APP_ENV` means production

`isProductionEnv` decided that an empty `APP_ENV` meant development unless `NODE_ENV` was
`production`, and Bun does not set `NODE_ENV`. A deployment that left out `APP_ENV` (systemd,
a buildpack, `bun run start`) skipped the production guard, sent cookies without `Secure`,
and signed tokens with keys derived from the app name.

- `APP_ENV` unset now means production, unless `NODE_ENV` is `development` or `test`
  (`bun test` sets `test`). Set `APP_ENV=local` for local work; generated `.env.example`
  files already do.
- Secrets that are not configured outside production fall back to a random value per
  process and `APP_KEY_PREFIX` instead of `<APP_KEY_PREFIX>-dev-<kind>`. Every copy of the
  framework loaded in one process shares it, but values signed by one process (a queue
  worker, a second server) verify in another only when `.env` sets the secret.
  `appDevSecret` is removed.
- Set `TOKEN_HASH_PEPPER` in your development `.env` too. Without it, API tokens, reset and
  verification tokens and MFA recovery codes stored by one process (a seeder, the server
  before a `bun --watch` restart) no longer match. Generated and framework `.env.example`
  files set `TOKEN_HASH_PEPPER=dev-token-pepper-change-me-please-32ch`.
- `appEnv()`, the `app.env` config value and `appConfig.env` report `APP_ENV` when it is set,
  otherwise `production` or the `development`/`test` `NODE_ENV`. They no longer report
  `local` for a process that runs as production.
- Bun's `development` server option follows the same rule, so production never serves
  Bun's development error page. Pass `server.native.development` to override it.

### Production boot rejects weak keys, a missing pepper and log mail

`assertProductionSecrets` now also fails boot when:

- `SESSION_SECRET`, `JWT_SECRET`, `TOKEN_HASH_PEPPER`, `SIGNED_URL_SECRET`,
  `OAUTH_STATE_SECRET` or `CSRF_SECRET` is set but shorter than 32 characters;
- `TOKEN_HASH_PEPPER` is unset, whatever the auth mode. It keys password reset and
  verification tokens and MFA recovery codes as well as API tokens; cookie apps without it
  failed every reset and MFA request with a 500;
- the active encryption key or lookup key of `KMS_ENCRYPTION_KEYRING` is a published example key;
- `MAIL_DRIVER` is anything but `smtp`. Keep `MAIL_DRIVER=log` with
  `MAIL_ALLOW_LOG_IN_PRODUCTION=true` only for an app that sends no mail or sends it
  through an injected `Mailer`. `docker-compose.prod.yml` now requires `MAIL_DRIVER` and
  passes the SMTP settings through.

It warns, without failing, when `CACHE_DRIVER` is `array` or `QUEUE_DRIVER` is `sync` or
`async`.

### `JWT_SECRET` no longer falls back to `SESSION_SECRET`

A JWT app in production without `JWT_SECRET` fails boot with "Set JWT_SECRET (32+
characters) for JWT authentication." `jwtOptionsFromEnvironment` reads only `JWT_SECRET`.
Set it to its own 32+ character value: one leaked `SESSION_SECRET` used to forge JWTs too.

### Password confirmation, OAuth state and signed URLs never borrow the JWT key

Apps without cookie auth signed password-confirmation cookies, OAuth state and signed URLs
with the JWT key. These keys now come from their own variables (`SESSION_SECRET`,
`OAUTH_STATE_SECRET`, `SIGNED_URL_SECRET`). In production an app that sets none of them gets
a blank key, and every signer refuses a blank key: a token app that uses password
confirmation (for example before MFA enrollment) must set `SESSION_SECRET`.

### Signed URL helpers reject an empty key

`temporarySignedUrl`, `hasValidSignature` and `createValidateSignatureMiddleware` throw
`Explicit signed URL secret is required.` for an empty or blank key, as they already did for
a missing one. Password-confirmation cookies and explicit OAuth state options refuse a blank
key the same way.

### Login and registration limits follow the production rule

Login and registration throttles picked local limits (100 a minute) unless `APP_ENV` was set
to something other than `local`, so `NODE_ENV=production` deployments got local limits. They
now use production limits (5 per 15 minutes for login, 10 a minute for registration)
whenever `isProductionEnv` is true. The `*_RATE_LIMIT_*` variables still override them.

### A route handler must return a `Response`

A handler that returns anything else (possible from plain JavaScript or an `any` cast) used
to produce an empty 200. It now fails with a 500 whose logged error names the route. Errors
that escape every middleware are logged and answered with a plain 500 instead of reaching
Bun. A hole in a sparse middleware list is skipped; it used to end the chain and call the
handler without the middleware after it.

### MySQL and MariaDB are no longer supported

Strata 7 supports PostgreSQL only. MySQL and MariaDB support is removed without a
compatibility layer:

- **Drivers.** `driver: 'mysql'` in a connection definition, `DB_CONNECTION=mysql` or
  `mariadb`, and a `mysql://` or `mariadb://` database URL are rejected by the existing
  configuration checks, like any other unknown driver or scheme. `DatabaseDriver` and
  `SqlDriver` are `'pgsql'`.
- **Removed exports.** `@getstrata/core/database/mysqlConnection` (`createMysqlConnection`,
  `createMysqlPool`, `createMysqlConnectionFromPool` and their types), `resetMysqlLoaderForTests`
  from `@getstrata/core/testing`, and `MySqlGrammar` from the schema exports.
- **Schema.** The MySQL grammar is gone, and with it `AUTO_INCREMENT`, `CHAR(36)` UUIDs and
  `FULLTEXT` indexes. On PostgreSQL, `fullText()` builds a GIN expression index.
  Use [matching search predicates](DATABASE.md#full-text-search) or use
  `ginIndex()` for an existing `tsvector` column.
- **Persistence error codes.** `DATABASE_FOREIGN_KEY_CONSTRAINT` and
  `DATABASE_REFERENCED_RECORD` were produced only for MySQL errors and are removed from
  `PersistenceErrorCode`. PostgreSQL foreign-key failures keep reporting
  `DATABASE_RELATED_RECORD_CONSTRAINT`.
- **Starter.** `create-strata` has no `--database` option (see the next section), and a
  `mysql` entry in `--docker-services` is rejected. Generated apps no longer write
  `MYSQL_URL` or a MySQL Compose service, and never depend on `mysql2`.
- **Environment.** The framework and its test tooling no longer read `MYSQL_URL` or
  `MYSQL_OBSERVABILITY_ADMIN_URL`.
- **Peer dependency.** `mysql2` is no longer an optional peer of `@getstrata/core`.

**Action:** move the application's data to PostgreSQL before upgrading, then point
`DATABASE_URL` at it with a `postgres://` or `postgresql://` URL and remove `mysql2`,
`MYSQL_URL` and any MySQL Compose service. Review raw SQL for `?` placeholders, backtick
quoting and MySQL-only functions; PostgreSQL uses `$1` placeholders and double quotes.

### SQLite is no longer supported

SQLite support is removed as well, without a compatibility layer. Configuration that an
older application still carries is refused at the first point that reads it, with a message
that names PostgreSQL:

- **Drivers.** `driver: 'sqlite'` in a connection definition fails with a `PersistenceError`
  (`DATABASE_CONFIG_INVALID`). `DB_CONNECTION=sqlite`, a `sqlite:` `DATABASE_URL` or
  `APP_DATABASE_URL`, and the same settings for the queue commands fail at boot. A migration
  declared for a driver other than `pgsql` fails when it is declared.
  `DatabaseConnectionOptions` is the PostgreSQL options type; `SqliteDatabaseOptions` is
  removed.
- **Removed exports.** `@getstrata/core/database/sqliteConnection` and
  `createSqliteConnection` (also from the root and `@getstrata/core/database`), `SqliteGrammar`,
  and the optional `DatabaseConnection.observeReadOnly`. That independent read-only observation
  existed only for file-backed SQLite; the outbox and failed-job metrics collectors observe
  PostgreSQL through their scoped read-only transaction, as before.
- **Signatures.** `resolveDatabaseOptions` from `@getstrata/bootstrap/databaseCommands` no
  longer takes `root`, which only resolved SQLite file paths.
- **Errors.** `SQLITE_*` driver codes are no longer classified: `mapDatabaseError` reports
  `DATABASE_OPERATION_FAILED` for them and `mapDatabaseHttpError` a 500. The outbox worker's
  RLS check now reads `RLS outbox workers require at least two configured connections.`
- **Testing.** Import `createTestApp` from `@getstrata/bootstrap/testing` and supply
  `{ start, environment }`. Pass your migrated PostgreSQL URL through the test
  environment. See the [testing guide](TESTING.md) for the start factory.
- **Starter.** `create-strata` no longer has a `--database` option and the wizard no longer
  asks for one. An explicit `--database`, whatever its value, fails with a message that names
  PostgreSQL. `strata.layers.json` still records `"database": "postgres"`; a layers file that
  records any other database is refused. Every generated app now gets the restricted
  `strata_app` runtime role, its provisioning in `src/bootstrap/ensureDatabase.ts` and
  `db/ensure-postgres-app-role.sql`, and `--docker` always includes the `postgres` service.
  Choose `--tenancy=rls` for tenant isolation. The default `--tenancy=none` creates a single-tenant app.
  Generated Dockerfiles no longer declare a storage volume for a database file.
- **PostgreSQL 19 images.** The repository's Compose files and the generated
  `docker-compose.yml` pin `postgres:19.0` (generated apps used `postgres:16-alpine`, the
  repository `postgres:18.4`). The generated data volume now mounts at `/var/lib/postgresql`,
  as images from PostgreSQL 18 on require. The new image does not start on a data volume
  written by an older major version: dump the old database (`pg_dumpall`) and restore it into
  the new container, or keep the previous image tag until you do.

**Action:** move the application's data to PostgreSQL before upgrading, then point
`DATABASE_URL` and `MIGRATION_DATABASE_URL` at it with `postgres://` or `postgresql://`
URLs and remove `DB_CONNECTION=sqlite`. Replace `createSqliteConnection` and
`{ driver: 'sqlite', filename }` with `{ driver: 'pgsql', url }`, set the test database URL in your
test environment, and drop `--database` from scripts that run `create-strata`. Review raw SQL for
`?` placeholders and SQLite functions such as `strftime`, `julianday` and `typeof`;
PostgreSQL uses `$1` placeholders, and `timestamptz` columns read back as `Date`, not ISO
text.

### One validated environment

Boot now checks every typed variable the framework reads before anything else: before the
production secrets checks, database provisioning, migrations and connections. Each subsystem
owns its rules (`queueEnvSchema`, `cacheEnvSchema`, `mailEnvSchema` and so on, exported next to
their readers) and reads through them; `frameworkEnvSchema` from `@getstrata/bootstrap`
combines them. One `EnvValidationError` (from `@getstrata/core/config/envSchema`, with an
`issues` list) names every invalid variable and what was expected. A value is repeated only for
integers, flags and choices, and only when it is a short name-like string such as `Redis` or
`12O`; URLs, keys and anything else never appear in the message. Values are compared exactly,
so `" true"` or `"redis "` is an error rather than a value one reader trims and another does
not. A blank variable, or one passed as `undefined` in `environment`, counts as unset, so it falls
back to the application's own default (from `defineApp`'s `defaults`) before the framework's.

Variables of features that are switched off are checked too: `API_TOKEN_DEFAULT_EXPIRY_DAYS=0`
in a cookie-only application, or a malformed `MAIL_PORT` with `MAIL_DRIVER=log`, now stops
startup instead of being ignored. Driver limits that the shared rules cannot express, such as a
Redis cache's 10000-entry ceiling, are checked at the same point, before provisioning. So are the
settings the services and HTTP transport are built from: `QUEUE_DRIVER=redis` without
`REDIS_URL`, `STORAGE_DRIVER=s3` without its credentials and bucket, the removed
`TRUST_FORWARDED_FOR`, an invalid tracing collector endpoint
(`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`, checked with the exported
`resolveTracingEndpoint`) and an unsafe `SIEM_EXPORT_URL`. These used to fail only after
migrations had run. The services are built from the values resolved at that point
(`resolveApplicationServiceConfig`, passed to `createApplicationServices` as `config`).

Values that used to fall back silently now stop startup:

- Flags (`AUTH_DEV_HEADERS`, `TENANT_DEV_HEADERS`, `APP_DEBUG`, every `FEATURE_*`,
  `MAIL_SECURE`, `TRUST_FORWARDED_HOST`, `UPLOAD_ALLOW_UNKNOWN_MIME`, `OTEL_SDK_DISABLED` and
  the other `*_ALLOW_*` flags) accept exactly `true` or `false`. Any other value used to read
  as off, except for the flags that are on by default (`FEATURE_ETAG`, `FEATURE_REGISTRATION`,
  `SAML_WANT_RESPONSE_SIGNED`), where it read as on.
- `RATE_LIMIT_PER_MINUTE`, `MAX_REQUEST_BODY_BYTES`, `LOGIN_RATE_LIMIT_*` and
  `REGISTER_RATE_LIMIT_*` must be positive whole numbers. A malformed value used to fall back to
  the default, and a fraction was truncated.
- `SIEM_EXPORT_FORMAT` must be `json` or `cef` (an unknown value used to mean `json`), and
  `SIEM_EXPORT_BATCH_SIZE` a whole number from 1 to 10000.
- Integers are whole decimal numbers everywhere: `1e3` and `1.0` are rejected for
  `QUEUE_MAX_ATTEMPTS`, `QUEUE_BACKOFF_MS`, `MAIL_PORT` and the others. `OTEL_TRACES_SAMPLER_ARG`
  is a decimal from `0` to `1`; exponent forms such as `1e-3` are rejected.
- `parseFrontendMode` accepts `react` and `api`. An unknown or padded value throws
  an `EnvValidationError`. A blank `FRONTEND_MODE` in `defineApp` defaults to the
  configured frontend.
- A blank value means unset everywhere: `QUEUE_DRIVER=` selects `sync` instead of failing.

The messages changed: `Unknown queue driver.`, `Unknown cache driver.`, `Unknown storage
driver.`, `Unknown mail driver.`, `Unsupported tracing sampler.`, `Unsupported scheduler
coordination.`, `Unsupported FRONTEND_MODE.`, `Unknown frontend mode …`, `MAIL_SECURE must be true or false.`,
`SHUTDOWN_TIMEOUT_MS must be …` and `Environment variable "X" must be …` are now
`EnvValidationError` lines such as `QUEUE_DRIVER="Redis": expected one of sync, async, redis`.
Match on the error class or its `issues`, not on the text.

`parseApplicationConfig` and `configInteger` never echo a value, whatever the rule says, and
schemas passed to them may now use `oneOf`, `boolean`, `secret` and `expected` (a description
for a `pattern`). A rule whose `default` breaks the rule itself, or that is both `required` and
defaulted, now throws a `TypeError` when it is checked; `configEnum` rejects an empty choice.
`composeEnvSchemas` joins subsystem schemas and throws if two declare the same variable.

A `DATABASE_URL` or `APP_DATABASE_URL` that is not a `postgres://` or `postgresql://` URL is
rejected at boot; schemes are read case-insensitively. A server URL must also be complete:
`postgres:`, `postgres://` or `postgres:local` fails at boot rather than at connect time.

Removed: `appEnvSchema` (it declared defaults the runtime ignored), the bootstrap constants
`DEFAULT_CACHE_TTL_MS`, `DEFAULT_CACHE_MAX_ENTRIES`, `DEFAULT_CACHE_DRIVER`, `DEFAULT_QUEUE_DRIVER`
and `DEFAULT_API_TOKEN`, and `isCacheDriver` (use `CACHE_DRIVERS`). Generated apps no longer
write `DB_CONNECTION`: their database module fixes the driver, and nothing in a generated app
read the variable.

`serveApplication` takes the graceful shutdown timeout from the booted application's
environment (`BootstrappedApp.config.shutdownTimeoutMs`), not from `process.env`, so an
`environment` passed to `bootstrapApp` governs `SHUTDOWN_TIMEOUT_MS` like every other variable.

### A PostgreSQL pool connects to the database its URL names

Bun lets `PGDATABASE`, `PG_DATABASE` and a `dbname` query parameter replace the database in a
connection URL's path. For a `postgres://` or `postgresql://` URL with a database in its path,
`createBunSqlPool` and the framework's own pool now pass that database to Bun explicitly, so
`postgres://host/app` connects to `app` whatever the environment says. Whitespace around the URL
is ignored, as Bun ignores it. If you relied on one of
those variables or on `?dbname=` to choose the database, put the name in the URL path instead.

A URL without a database in its path, or in a form Bun reads itself (such as `host:5432/app`),
behaves as before. A path that is not valid percent-encoding is now refused with an error
instead of being replaced from the environment.

### User-owned row policies

Early 7.0 starters used a tenant-wide array of user IDs in user-owned policies.
For existing apps, add a new migration that runs `enableUserOwnedRlsSql(table)`
from `@getstrata/core/tenant/enableTenantRls` for each affected table, usually
`sessions` and `auth_one_time_tokens`. Preserve any custom policy conditions.
The helper replaces `tenant_isolation` for reads and writes. Apply the change
in a transaction and test tenant and identifier access under the runtime role.
Keep the previous policy SQL for rollback. Editing an applied migration or
updating the package alone does not replace a stored policy.

The new policy checks the owner with a correlated `EXISTS`. This avoids building
an array for a single session lookup in a large tenant. Unfiltered listings
can scan more rows for small tenants. Filter by user where appropriate.
The generated `0008_auth_credential_indexes` migration indexes `user_id` on
each installed credential table. Verify these indexes in older projects.

### Model data and writes

For PostgreSQL JSON and JSONB columns, use `json`. A native string remains a string.
For serialized JSON stored in a TEXT column, switch to `json-text` to keep parsing
on read and serializing on write. The `json` cast reads TEXT as plain text.

Every object or array written through the 6.x `json` cast to a PostgreSQL JSON
or JSONB column was stored as a JSON string scalar. Strata 7 reads these rows
as strings. Migrate affected rows before relying on object or array values.
This does not apply to native objects written through other paths.

Back up the table and rehearse the migration on a copy. Pause writes, inspect
the string rows and record only confirmed affected IDs in a temporary table
such as `reviewed_entries(id)`. A legitimate string can itself contain valid
JSON. This example for `entries.metadata` decodes one layer on PostgreSQL 16+.

```sql
UPDATE entries AS e
SET metadata = (e.metadata #>> '{}')::jsonb
WHERE e.id IN (SELECT id FROM reviewed_entries)
  AND jsonb_typeof(e.metadata) = 'string'
  AND CASE WHEN pg_input_is_valid(e.metadata #>> '{}', 'jsonb')
           THEN jsonb_typeof((e.metadata #>> '{}')::jsonb) IN ('object', 'array')
           ELSE false END
RETURNING e.id, jsonb_typeof(e.metadata);
```

For a JSON column replace both `::jsonb` casts with `::json`, use `json_typeof`
throughout and pass `'json'` to `pg_input_is_valid`. Run in a transaction.
Compare returned IDs and types with the reviewed set, verify representative
values through the application and roll back on discrepancies. Preserve
legitimate strings and investigate skipped rows separately.

- Pass a plain predicate object to a relationship's `where()`, including in
  `whereHas` callbacks. Invalid filters now throw synchronously at
  `where()`. The query captures nested arrays when composed.
- For transformed upserts, include every non-conflict column the hook adds
  or changes in a nonempty `updateColumns` list, or omit the list. Leave derived
  fields to the hook or include them explicitly. Each listed column must still
  be present with a defined value after transformation. An empty list still selects
  `DO NOTHING`. Incomplete lists now fail before SQL execution.
- Omit optional filter keys explicitly. Undefined values and empty operator objects
  now throw. Use `null` for a null comparison.
- Use `newRecord` for mass assignment and `set` for trusted fields. The first
  save preserves explicit attributes, including relationship keys.
- Use the selected model's `query()` for scoped writes. The underlying
  `ModelQuery.query` has been removed. Advanced `repository()` access bypasses
  model scopes. Replace static `$scopes` with reusable query functions or
  registered definition scopes. Choose eager aliases that do not shadow model members.
- Custom `transformWrite` hooks now run on batches and conditional updates.
  Remove duplicate manual transformations. For SQL increments on these repositories,
  lock the row and use an individual update instead. See the [write contract](ORM-REFERENCE.md#write-contract).
- Cursor metadata uses `current_cursor` for the supplied cursor. Update consumers
  that used `prev_cursor` and keep navigation history in the client.

### Application events and audit exports

Replace `EventBus.on` and `EventBus.emit` with `listen` and `dispatch`. Dispatch
awaits the listeners present at the start in registration order. A failure
does not skip later listeners. Catch `AggregateError` and inspect `errors` for
the original failures before retrying, since successful handlers already ran.

The separate `listenTransactional`, `dispatchTransactional` and
`hasTransactionalListeners` methods never owned a database transaction and
have been removed. Use explicit transactional repository effects to veto a
write or `tx.afterCommit` to publish an event after a successful commit.

Replace `exportPendingAuditLogs(runSql, environment, signal)` with
`createAuditExporter({ runSql, environment })(signal)`. The scheduler registers
`audit-export` only with `FEATURE_SIEM_EXPORT=true`. If you monitor the former
default heartbeat, register your own health check explicitly.

## 6.0 → 6.1

6.1 needs no code changes for applications that work today. Malformed input from token
issuers and identity providers is now rejected with a clear error instead of being
accepted or failing later, and a few types are more precise. Check the authentication
section if you issue your own JWTs or run a custom identity provider.

### Malformed identity input is rejected

- **JWT and OIDC ID-token `sub` must be a string or a number.** Any other value used to
  pass. With the JWT guard, a signed token with `sub: true` became user 1 through
  `Number(true)`. Such tokens now fail authentication. Tokens from issuers that follow
  RFC 7519 are unaffected.
- **GitHub OAuth:**
  - A token response without a nonempty string `access_token` throws
    `GitHub OAuth token exchange failed.` A `null` body used to throw a `TypeError`.
  - A profile without a numeric or nonempty string `id`, or with neither a string `name`
    nor a string `login`, throws `GitHub OAuth profile was malformed.` Before, a missing
    id could link an account under the provider user id `"undefined"`.
  - A `name` that is not a string falls back to `login`.
- **OIDC token responses:** an `access_token` or `id_token` that is not a string is treated
  as missing. It fails with the existing `OIDC token exchange failed.` or
  `OIDC token exchange did not return an ID token.` error instead of a later `TypeError`.
- **JWKS:** keys whose `kty`, `kid`, `n` or `e` are not strings, and entries that are not
  objects, are skipped. A token signed only by such a key fails as an invalid signature
  instead of throwing from `createPublicKey`.

If your logs show one of these errors after upgrading, the identity provider or token
issuer is sending a value the framework used to accept by accident.

### More precise types

These widen or narrow to what the code always did, so existing code keeps compiling.

- **`runWithAuthContext(user, source, callback)` returns exactly what the callback returns.**
  It is now generic over the callback's return type `R`, instead of returning
  `T | Promise<T>`. A callback returning `Promise<X>` now gives `Promise<X>`.
- **`snapshotQueueJobEnvelope`** accepts any object payload; it already checked the payload
  at runtime. The new `OutgoingQueueJobEnvelope` type from `@getstrata/core/queue/jobRunner`
  describes that input.
- **`JsonResource` instances type `constructor` as `typeof JsonResource`**, so
  `this.constructor.wrap` needs no cast in subclasses.
- **New exports:** `etagFromModel` from `@getstrata/core/http/etag` (the same ETag as
  `etagFromResource`, for a model that is not typed as `EtagVersioned`), and
  `decodeJwtHeader` and `decodeJwtClaims` from `@getstrata/core/auth/jwt`. The claims
  decoder applies the `sub` check above and expects a token whose signature is already
  verified.

### For contributors

- Lint has zero warnings, and `lint:ci` fails on any Biome warning. It also runs the
  ESLint spacing rules, which CI did not run before.
- The pre-push hook runs the new `verify:exports` script, which builds the core package and
  checks that every declared export exists in the built JavaScript, including the shared
  subpath shims.
- `SINGLE_CAST_LIMIT` is down to 260.
- These files were split into responsibility modules; import paths and exports are
  unchanged:
  - `database/query.ts`
  - `runtime/application.ts`
  - `events/outbox/index.ts`
  - `queue/redisStreams.ts`
- Tests use `defined()` from `tests/helpers/defined.ts` instead of non-null assertions.

## 5.0 → 6.0

6.0 is a type-level release: runtime behaviour is unchanged except for one clearer error
message. The major version is for the force-deleted listener types, which reject listener
code that 5.0 accepted. Check that section first; everything else affects only unusual code.

### Force-deleted listeners are typed with the key they receive

A `force-deleted` listener has always received only `{ id }` at runtime: the record is gone
and is not re-read, and the key value is published under `id` whatever the primary key
column is named. Its type used to claim the full row. It is now `ForceDeletedRow<R, K>`
(`Readonly<{ id: R[K] }>`), and `TransactionalRepositoryListener<R, K, 'force-deleted'>`
receives a publication whose `row` is that stub.

Runtime behaviour is unchanged. What can stop compiling:

- A `defineModelListener(Model, 'force-deleted', handler)` handler that reads anything but
  `row.id`. Read only the key; anything else was `undefined` at runtime.
- One listener token registered for several actions including `'force-deleted'` in
  `repositoryEffects()`, `modelEffects()` or `defineRepository({ effects })`. Tokens are typed
  by their payload, so register the force-deleted listener under its own token, typed
  `AfterCommitRepositoryListener<ForceDeletedRow<R, K>>` or
  `TransactionalRepositoryListener<R, K, 'force-deleted'>`. One handler can serve both tokens
  if its parameter is typed `RepositoryRow<R, K, RepositoryAction>` (or
  `RepositoryPublication<R, K, RepositoryAction>` for transactional listeners).

New exported types: `ForceDeletedRow`, `RepositoryAction`, `RepositoryPublication` and
`RepositoryRow` from `@getstrata/core/database`, and `ClassModelKey`/`ClassModelRow` from
`@getstrata/core/database/model`.

### Smaller type changes

- **`Model.get()` and the relation host's `get()` take string keys only.** Their key type
  is now `keyof R & string`. Entity keys are column names, so only code passing a number or
  symbol key is affected.
- **Widened, so existing code keeps compiling:** `BoundModelFacade.hydrate` accepts
  `Partial<R>`. `RepositoryQuery.withHasMany`/`withMorphMany`/`withHasManyThrough` gain a
  trailing key type parameter with a default. `RelatedModelClass` declares its optional
  `scopeQuery()`. `FactoryDefinition`'s type-only brand is optional.
- **`WhereBuilder`'s second type parameter is constrained to `QueryWhere<TEntity>`** (it
  was `object`). The default is unchanged; only code naming an unrelated where type is
  affected.

### Clearer error for a misused model static

Calling a model's static query methods with a `this` that is not a bound model facade (for
example a detached `const { query } = Post; query()`) now throws
`TypeError('Expected a bound model facade.')` up front. It failed with a less specific
`TypeError` a moment later before.

### For contributors

- `check:type-casts` also limits single-step `as T` casts in `src` (`SINGLE_CAST_LIMIT`),
  and the double-cast limit is down to 1. Both limits must equal the current count.
- The coverage gate requires 100% functions as well as 100% lines.
- `model.ts` and `baseRepository.ts` were split into responsibility modules; import paths
  and exports are unchanged.

## 4.0 → 5.0

5.0 is a cleanup release: every framework source file is now held to 100% line coverage,
and most unchecked type casts are gone. The breaking changes are small and mostly
type-level. Check the `morphTo()` change first: it is the only one that can affect code that works today.

### `morphTo()` requires the morph name

`Model.morphTo(map, morphName)` no longer infers the morph name from the calling method.
The inference read the stack trace, which Bun shortens for `return this.morphTo(...)`, so
it could silently pick a wrong name. Pass the name explicitly, as in
`this.morphTo({ post: PostDefinition }, 'subject')`. A missing or blank name throws
`TypeError`. The type and id columns still default to `<name>_type` and `<name>_id`.

### Type changes from removing unchecked casts

These are type-level only; runtime behaviour is unchanged unless noted.

- **`AuthUser.abilities` is `readonly string[]`.** It was always a frozen array at runtime.
  Code that assigns it to a mutable `string[]` needs `[...user.abilities]`.
- **`ModelDefinition.construct` receives `ModelBinding<R, K, never>`.** The concrete
  repository type was never tracked there; custom constructors that read repository-specific
  members from the binding must narrow it themselves.
- **`repositoryEffects()` returns the exact definition type** instead of
  `AnyRepositoryDefinition`.
- **Reading `definition`, `name` or `$fillable` from a model facade over a plain repository
  binding throws** `A model requires a registered definition.` It used to fail later with an
  unrelated `undefined` error.

### New: jobs can run inside their tenant's database scope

Opt-in, so existing jobs are unchanged. A tenant-signed job can set
`tenantScope = 'database'`: each attempt then runs in one tenant-scoped transaction,
passed as `context.tenantDatabase`, and the unscoped `context.database` is withheld. Keep
such jobs short, because the transaction is held for the whole attempt. See
[background jobs](./TENANCY.md#background-jobs).

## 3.8 → 4.0

4.0 makes the cache tenant-aware and tightens authentication. Most applications need no
code changes, but several defaults and runtime limits change. Review each item below and
plan the cache rollout before deploying.

### Cache: partitioned by tenant (tenancy enabled)

With `tenancy: 'rls'`, the application cache is now partitioned by tenant.
Keys and tags written inside a tenant are visible only to that tenant. See
[tenant-scoped cache](./TENANCY.md#tenant-scoped-cache).

- **Cold cache on deploy.** Entries cached before the upgrade are not read again; expect
  extra database load until the cache refills. They expire on their own TTL.
- **Work outside any tenant uses the application-wide cache.** This covers boot, CLI
  commands, scheduled tasks and system jobs. A tenant cannot read it.
- **A tag flush outside any tenant reaches every tenant.** System writes (commands,
  seeders, scheduled tasks) invalidate every tenant's copies. A flush inside a tenant
  reaches only that tenant. Key and prefix invalidations stay within the current partition.
- **`clear()` inside a tenant clears only that tenant;** outside any tenant it clears
  everything. `size()` always reports the whole store.
- **Per-tenant work in commands and scheduled tasks** must enter the tenant with
  `runWithTenantDatabase(database, policy, tenant, work)` to use that tenant's partition.
- **Opting out.** `defineApp({ tenantScopedCache: false })`, or `tenantScoped: false` for
  `createCacheStore` and `createCacheBindings`. Do this only if every key and tag is
  already tenant-qualified or genuinely global.

`tenancy: 'none'` applications keep one shared cache by default and are unaffected by
this section. Set `tenantScopedCache: true` to partition anyway.

### Cache: at most 15 tags per tenant-scoped entry on Redis

A tenant-scoped entry stores each application tag twice (per tenant and across tenants)
plus one membership tag, against Redis's limit of 32 tags per entry. Inside a tenant, a
Redis entry can therefore carry **at most 15 distinct tags** (previously 32). An entry
over the limit is rejected with:

```text
Tenant-scoped cache entries support at most 15 tags on this store (each tag is kept per tenant and across tenants); received N.
```

**Action:** find cache calls that attach more than 15 tags (`tags(...)`, `remember`,
`attachTags`) and reduce them, for example by tagging a broader resource. The array
driver and work outside any tenant are unaffected.

### Cache: `defineApp` honours `CACHE_TTL_MS` and `CACHE_MAX_ENTRIES`

`defineApp` applications previously ignored these variables and always used 3,600,000 ms
and 100 entries. They now honour them, as the legacy provider already did. The defaults
are unchanged.

**Action:** if your environment sets either variable, check that its value suits the
application cache.

### Queue: tenant-signed jobs run inside their tenant

A queued job whose verified handoff carries a tenant now runs inside that tenant's
context. Its cache use is partitioned and its throttle and validation keys are tenant
aware. A job whose tenant lacks a positive integer `id` is rejected with
`Queue job tenant requires a positive integer id.` Tenants attached by the framework's
HTTP dispatch always carry one.

Tenant context in a job does not make the database tenant-scoped. Call
`runWithTenantDatabase` before tenant queries, as before.

### Auth: the account record, not the token, decides role and verification

For JWT authentication, role and email-verification state now come from the account
record, not from token claims. When a role-ability resolver is configured (the HTTP
kernel wires one), abilities claimed by a token are narrowed to what the account's
current role grants.

**Effect:** a token minted before a demotion or a role change loses abilities the role no
longer grants, immediately rather than at token expiry. No action is needed unless a
client relied on claims outliving role changes.

### Errors: messages of non-framework errors are no longer exposed

An error that is not a framework `HttpError` but carries a `status` (for example from an
SDK or a `fetch` client) keeps its status code. Its own message and details are replaced
by the framework's default message for that status.

**Action:** if clients depended on those upstream messages, throw an `HttpError` with an
explicit, safe message instead.

### Database: projection expressions use the dialect's own identifier quoting

Projection expressions passed to aggregates (`sum`, `avg`, `min`, `max`) are validated
against the active dialect's identifier quoting. On MySQL, backtick-quoted identifiers
now work, where they previously threw `Unsafe projection expression`. Double-quoted
identifiers on MySQL are now rejected.

**Action:** on MySQL, quote identifiers in projection expressions with backticks, or let
the repository build the expression.

### Rolling out the cache change

During a rolling deploy, 3.8 and 4.0 processes disagree about cache partitions. 3.8
workers ignore the invalidation job's new `scope` field and flush only unpartitioned
tags, while 4.0 HTTP processes read and write tenant partitions. Until every process
runs 4.0, a write handled by a 3.8 process can leave 4.0 tenant entries stale.

Choose one:

1. **Drain, then deploy (no staleness).** Stop 3.8 HTTP and queue workers, deploy 4.0
   everywhere, then start. Invalidation jobs queued by 3.8 carry no `scope`; 4.0 workers
   run them outside any tenant, which reaches every partition.
2. **Rolling deploy (bounded staleness).** Accept that entries cached during the rollout
   may be stale for up to one cache TTL (`CACHE_TTL_MS`, 1 hour by default). Shorten the
   TTL before deploying to narrow the window.

No database migration is required. Rolling back to 3.8 discards the partitioned entries:
3.8 does not read them, and they expire on their own TTL.
