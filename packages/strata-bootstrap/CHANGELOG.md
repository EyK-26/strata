# @getstrata/bootstrap changelog

## 17.0.0

- Remove the starter upgrade commands and cross-major adoption. Capability installers now require a project and Strata dependencies on the current major.
- Require existing migration history to record checksum and application_order columns. The runner no longer reconstructs execution order from filenames.
- Use direct job and listener exports. Pass the SQL dialect explicitly to assertSafeProjectionExpression.

## 16.0.0

- Generate complete CRUD modules with requests, policies, tests, factories and seeders. Group named routes with typed URLs and inherited access rules.
- Add scoped relationship queries, model lifecycle helpers, richer form validation, application test fakes and optional React navigation.
- Coordinate jobs with renewable locks, rate limits, chains and batches. Existing apps adopting durable flows need a migration, runtime grants and a registered listener. See docs/QUEUES.md.

## 15.0.1

Keep registration neutral after verification mail failures, reject built-in command names before scaffolding, record native upload overflows as 413, and explain unsupported migration history.

## 15.0.0

- Replace ORM repositories with execution-scoped model queries and typed table queries. Use explicit sessions for work outside an application scope.
- Preserve tenant and transaction ownership across queries, eager loads and model writes. Make projections read-only and apply relationship limits per parent.
- Generate model-based controllers and modules. Review the 14.x to 15.x migration in docs/UPGRADING.md before upgrading.

## 14.1.0

- Use a single operations read for the built-in workspace lookup while retaining transactions for custom resolvers. An unavailable connection before that read now returns a generic HTTP 503.
- Avoid duplicate account transforms, unnecessary observer work during model hydration, and temporary allocations in HTML responses and multipart parsing.
- Check the outbox lease clock after acquiring the delivery lock in a single database query.

## 14.0.0

Unify Unicode and password validation, correct SDK query encoding, support reviewed scaffold upgrades, and simplify typed services and resource generation. See the 13.x to 14.x upgrade guide before deploying.

## 13.0.0

Reduce HTTP request overhead across execution scopes, transport, JSON responses, throttling and telemetry. Custom renderers can request a CSP nonce on demand. Generated layouts retain their existing nonce and CSRF behavior.

## 12.0.1

Prevent duplicate create-table migrations across generators. Improve workspace sign-in guidance, provider diagnostics and enterprise session controls. Align authentication qualification with generated application settings.

## 12.0.0

Strata 12 records migration order, evaluates nested request rules once and protects conditional writes with row locks. It adds model-backed controller scaffolding and typed SDK request bodies. Review validator opt-in, serialization, migration privileges and generated clients in the 11.x to 12.x upgrade guide.

## 11.1.0

- Use `kernel.bindModelByKey` for slugs and UUIDs. Application commands can use `withDatabase` and `withWorkspace` for scoped database access.
- Generate working resource controllers, inferred form requests and typed event publishers. Applications still register their routes and policies.
- Preview starter changes with `bunx create-strata@11.1.0 upgrade:diff`. See [the upgrade guide](https://github.com/EyK-26/strata/blob/v11.1.0/docs/UPGRADING.md).
- Set `sessionRevision` to invalidate workspace SSO sessions while preserving identity links. Workspaces with a custom session lifetime may require a fresh sign-in after the upgrade.
- Reduce request overhead and add `kernel.read` for GET and HEAD endpoints that need no database ports.

## 11.0.0

- Move generated account HTTP actions into bootstrap controllers. Keep application routes, policies and views in the app. Configure workspace OIDC or SAML connections, require SSO per workspace and bound enterprise session lifetimes.
- Denied record policies now return 404 by default. Use `conceal: false` for intentional disclosure. Production startup rejects placeholder credentials in custom schema secrets and connection URLs.
- Generate tenant-scoped modules automatically in RLS applications. Use `create-strata upgrade:plan` to prepare a starter comparison and `bun strata queue:failed <id> --show-reason` for local queue diagnostics.
- Reduce request overhead by reusing route dispatch, sharing response header work and skipping empty resource cleanup. See [the upgrade guide](https://github.com/EyK-26/strata/blob/v11.0.0/docs/UPGRADING.md) before deploying.

## 10.0.0

- Use Bun 1.5.0 or later and PostgreSQL 19 or later. Upgrade the Strata runtime packages and CLI together. Package ranges now allow compatible updates within the same major.
- Register jobs, command handlers, listeners and scheduled tasks on application modules. Declare record binding and authorization on routes. Inspect declared routes without opening a database.
- Account workflows distinguish browser sessions, bearer credentials and workspace membership. External sign-in uses a stable provider subject. Link an existing account explicitly before using its external identity.
- Production and staging migrations require a pre-provisioned database and restricted logins. Supply separate migration, runtime and operations credentials for workspace deployments. Readiness checks migration checksums and the permissions needed by the selected workspace resolver.
- The testing entry point supports isolated application clients and real credential flows. Use a dedicated test database and keep test settings out of production.
- Import secured model binding from `@getstrata/core/http/securedRouteModelBinding`. The duplicate Bootstrap entry point and root re-exports have been removed.

## 9.0.0

- Bun 1.5.0 or newer is required, and an older Bun is refused at load. Native route values are served (they used to return 404), HTML bundle routes answer 405 to methods other than GET and HEAD, a `:` in the middle of a path segment is literal, and `development: false` no longer turns on `reusePort`. One-shot Redis clients reconnect a bounded number of times.
- Published Redis types are `RedisCommandClient` and `RedisChannelConnection`, which replace `Pick<RedisClient, 'send'>`.
- The published CLI runs `migrate`, `migrate:status`, `migrate:rollback`, `migrate:fresh`, `auth:provision-admin` and `encryption:rotate` from the app definition. `defineApp` returns `checkEnvironment`, `migrations` and, for account apps, `accountCommands`. `migrate` is now optional, and `migrations`, `auth.accounts` and `auth.initialAdmin` are new. In `strata.config`, the `migrate`, `fresh`, `migrateStatus` and `rollback` keys are removed and `seed` is added. The CLI no longer calls `close()` on config entries, and an app that registers its own `auth:provision-admin` or `encryption:rotate` overrides the built-in command.
- Generated apps no longer carry `src/db/{migrate,rollback,status,fresh,migrationRuntime}.ts`, `src/cli/initialAdmin.ts` or `src/cli/encryptionRotation.ts`; use the CLI commands instead. New: `strata migrate --test`, `db:migrate:test` and `strata env:init`.
- The schema builder adds `enableTenantRls(table)` and `dropIfEmpty(table, context)`. `make:model -m` and `make:module` share one migration template, and `make:module` writes its own `create_<table>` migration. Scaffolded migrations need `@getstrata/core` and `@getstrata/cli` of the same version.
- `openapi:validate` and `createOpenApiValidateCommand` are removed. `compileStarterFeatures` and `GenerateOptions` no longer take `reference`.
- Generated apps:
  - `FEATURE_*` variables became defaults in `src/config/app.ts`.
  - The Dockerfile no longer sets `AUTH_DEV_HEADERS`, and the role SQL path changed.
  - Compose binds ports to 127.0.0.1 with `*_PORT` overrides, keeps Redis data in the named `redisdata` volume and moves the deploy services to the `prod` profile.
  - Dependency ranges are `^`, with `~` for Bun types. Installers refuse a framework of a different major version.
  - RLS apps warn at boot and in `secrets:check` while public tenancy is a stub.
- create-strata asks only what the flags leave open and offers passkeys. `--extras` and `--corporate` are removed, Adminer defaults to no, `--ci github` adds a workflow, and generated apps get an `AGENTS.md`.
- Migrations created within the same second run in creation order.

## 8.0.0

- Breaking release with no upgrade path from 7.x: start from a fresh `create-strata` app and a fresh database. Strata now needs PostgreSQL 19 or newer and Redis 8.12 or newer, and refuses older servers at startup (`MINIMUM_POSTGRES_MAJOR` replaces `SUPPORTED_POSTGRES_MAJORS`).
- Third-party dependencies are `>=` minimums at their latest stable release, in the packages and in generated apps; `@getstrata/*` packages stay pinned together. Peers need `@node-saml/node-saml` 5.2.0 and `@simplewebauthn/server` 14.2.1 or newer. Generated Redis services keep `/data` in a volume.
- `defineApp` is the only composition root. `createAppContext`, `createAppDependencies`, `createCoreProviders`, `createQueueProvider` and the `context`, `dependencies` and `providers` subpaths are removed; the event bus and view provider moved to `@getstrata/bootstrap/events` and `@getstrata/bootstrap/viewProvider`. `FEATURE_ETAG=false` now also applies to module `cachedJson`.
- PostgreSQL is the only engine: the `pgsql` arguments, the connection `driver` field, `resolveDatabaseDriver` and `SqlDialect.driver` are removed, and `assertDatabaseUrlNamesDriver` is now `assertPostgresDatabaseUrl`. Applications grant their own tables with `runtimeGrants`; core grants cover framework tables only.
- Query values bind exactly: unsafe integers, NaN, Infinity and NUL bytes are refused, `null` in `in`/`notIn` means SQL `NULL`, and `orderBy` accepts only `asc` or `desc`.
- Provisioning quotes role and database names, refuses names over 63 bytes and revokes `TEMPORARY`. Pass `production` to `PostgresAdminOptions`. RLS migrations refuse unisolated `tenant_id` tables unless `RLS_UNISOLATED_TABLES` lists them.
- A failed migration names the PostgreSQL reason. `migrate:rollback` and `migrate:fresh` undo the whole run when one down migration fails.
- Queues expose ports (`QueueDispatcher`, `QueueController`, `FailedJobReplayer`) through `queueCapabilities`, which replaces `Queue`, `SyncQueue`, `createQueue` and `queueControl`. Messages need a job id, an attempt count and a plain JSON payload, or they are quarantined; `failed_job.job_id` is required. Recording a failure never throws, and dispatch commands time out.
- Jobs and durable listeners receive the application services (`JobContext.services`). `defineApp` accepts `mail` and `storage` drivers, bound in every boot mode and used for account mail.
- Account flows (sign-in, MFA, SSO, registration, reset, verification, password confirmation) live in `services.workflows` with typed outcomes, and auth services exist only for the selected guards. Generated auth controllers only parse input and map outcomes.
- Account state fails closed: directory records need `is_active` and `auth_version`, principals need `isActive` and `authVersion`, and session and password-confirmation cookies always carry the account epoch. `revokeUserSessions` always advances it.
- Account emails go through `accounts.emailColumns` with `bindEmails`; `users.email_lookup` is required, and `encryption:rotate` encrypts existing data.
- SSO into an account whose email was never verified takes the account over and ends its earlier credentials. `FEATURE_MFA` and `FEATURE_EMAIL_VERIFICATION` are on unless set to exactly `"false"`.
- Policies decide lists with `viewAny`, and `view`, `update` and `delete` take the record; route policies are typed through `routePolicy`.
- `AppRouteMap` is typed and readonly; call a compiled route with `routeHandler` from `@getstrata/bootstrap/testing`. Apps register named throttles with `defineThrottles`, and an unknown name throws. Bare route handlers serve GET and HEAD, API-only apps answer unknown routes in JSON, and a malformed `x-tenant-id` or pagination parameter gets 400. `HX-Request` no longer selects HTML.
- Modules declare their own models and abilities, including workspace grants in RLS apps, and `make:module` writes them into the module. Apps with workspace grants refuse a module top-level `admin` grant.
- Each boot mode has its own result type (`BootstrappedApp.mode`), and an unknown mode throws. Production startup reports every configuration problem at once, and one Ctrl-C drains once.
- Storage drivers implement `exists`, `readStream` and `writeStream`; temporary URLs are the separate `TemporaryUrlStorage` capability.
- Scheduler, throttle and lease stores are passed explicitly (`createSchedulerLeaseStore`, a throttle store or Redis client). A failed scheduled occurrence runs again only with `retryFailed: true`, and `SchedulerLeaseStore` needs `fail()`. Cache key and tag limits are the same in every scope.
- Webhook signatures cover a timestamp and a delivery id: verify them with `verifyWebhookSignature`; `signWebhookBody` is removed. Webhook jobs carry the subscription and delivery ids. Outbound requests block IPv6 forms of blocked addresses.
- Stripe and OIDC verification are stricter, and GitHub OAuth uses PKCE through `createAuthorization()`.
- Removed: `logSecurityEvent`, `resizeImageContents`, the SAML string constructor and `namespacedRedisKey`.
- Bootstrap ships one module graph with self-contained declarations. The CLI ships declarations, needs the `bun` export condition and adds `secrets:check`.
- The starter offers the `cookie`, `token` and `cookie-token` auth stacks; `headers`, `jwt`, `cookie-token-jwt` and the retired flags are gone. Generated apps start from one consolidated schema, follow the SCIM specification, record their MFA and email verification choices in `src/config/app.ts` and derive database names from the project name, and `create-strata` ships its CHANGELOG.

## 7.0.0

- Pin administrative PostgreSQL connections to the configured database and check the target before schema changes.
- Use one role resolver and shared account mail workflows for HTML and API clients. Configure SCIM through the authentication integration.
- Use `createHttpKernel` for routes and `defineApp` for application assembly.
- Use `@getstrata/bootstrap/auth/passkeys` for account-scoped challenges and WebAuthn verification with the application’s SimpleWebAuthn dependency.

- Use `defineAuth` for guard selection, `applicationRoutes` for route composition, `readyAfterMigration` for readiness and `testEnvironment` to isolate HTTP test connections.
- Configure HTTP, commands and workers through one application definition. Providers and resources belong to the application that created them.
- Use active workspace memberships and application-owned grants for tenant authorization. Verified owners and administrators with MFA can manage their workspace. Signed user jobs can recheck access at execution.
- Register scheduled tasks only when enabled. Use the same request policies for routing, validation and OpenAPI.

## 6.0.0

Force-deleted listeners are typed with the { id } key they receive; smaller type tightenings

## 5.0.0

- Let jobs opt into their tenant's database scope; split relation modules; coverage and typing cleanups by @EyK-26 in https://github.com/EyK-26/strata/pull/443
- Test near-miss files and drop their coverage exemptions by @EyK-26 in https://github.com/EyK-26/strata/pull/444
- Bring coverage exemptions from 120 down to 21 by @EyK-26 in https://github.com/EyK-26/strata/pull/445
- Enforce 100% line coverage on every source file; require the morphTo morph name by @EyK-26 in https://github.com/EyK-26/strata/pull/446
- Remove 54 of 58 double casts and ratchet the rest by @EyK-26 in https://github.com/EyK-26/strata/pull/447
- Prepare 5.0.0: upgrade guide, runtime morphTo name check by @EyK-26 in https://github.com/EyK-26/strata/pull/448

## 4.0.1

- A job's tenant is typed so it can enter the tenant database scope

## 4.0.0

- Fix verified security and dialect bugs from framework review by @EyK-26 in https://github.com/EyK-26/strata/pull/432
- Make the cache tenant-aware by default by @EyK-26 in https://github.com/EyK-26/strata/pull/433
- Run tenant jobs in tenant context; fix formatting, test and hook tooling by @EyK-26 in https://github.com/EyK-26/strata/pull/434
- Gate live-service tests on reachability, not only configuration by @EyK-26 in https://github.com/EyK-26/strata/pull/435
- Pin tenant context in commands and scheduled tasks; document per-tenant work by @EyK-26 in https://github.com/EyK-26/strata/pull/436
- Fix stale tenant caches after writes outside any tenant; cache and test tooling by @EyK-26 in https://github.com/EyK-26/strata/pull/437
- Prepare 4.0.0: upgrade guide, cache rollout, clearer tag-limit error by @EyK-26 in https://github.com/EyK-26/strata/pull/438

## 3.8.0

Add an optional `createViewProvider` factory to `defineApp` for application-owned view configuration. The factory receives the frozen environment for each boot and replaces the default view provider before module and context providers register. Apps that omit it retain the default rendering behavior.

## 3.7.0

Add `automaticModelCacheInvalidation: false` to `defineApp` for applications that own cache invalidation. The default installs generated model-cache effects, and opting out preserves discovered listeners and explicitly registered effects.

Command boots expose failed-job replay for the effective queue. The default dispatch interface exposes only dispatch.

## 3.6.0

Add `createContextProviders` to `defineApp` for per-boot context providers. Use `contextServices` to expose selected application-lifetime services while their original provider retains lifecycle ownership.

Normalize the module API prefix in both `defineApp` and `createCoreProviders`. An explicit composer mount supplies the prefix for the mounted routes.

## 3.5.0

Add optional `createPublicTenancy` for per-boot public host lookups that respect HTTP request cancellation. Existing `publicTenancy` resolver objects keep their type and behavior.

Accept an application-owned tenant metadata resolver for SCIM and durable outbox delivery. Commands can opt into scoped outbox inspection and operator replay.

## 3.4.0

Accept an optional `environment` snapshot in `bootstrapApp()`. Each boot uses that input or a snapshot of `process.env`. Production and staging ignore `APP_DATABASE_URL`, `DATABASE_URL` and `MIGRATION_DATABASE_URL` from application defaults. If your app supplied a runtime URL through `defineApp({ defaults })`, move `APP_DATABASE_URL` or `DATABASE_URL` to the boot environment. Supply `MIGRATION_DATABASE_URL` there too if your app uses a separate migration connection.

Use the same public host-to-tenant resolver for server and application bootstrap, including the single-host `APP_URL` fallback.

## 3.3.0

Accept an application-owned `PublicTenancyOptions` resolver in `defineApp` for multi-domain tenancy. Apps that omit it retain the single-host `APP_URL` default.

## 3.2.0

Apply code and template styling and formatting

## 3.1.9

Fix graceful shutdown during the first SQL outbox poll.

## 3.1.8

Fix graceful shutdown for admitted outbox completions

## 3.1.7

Fix graceful shutdown for admitted queue jobs

## 3.1.6

fix: drain admitted request bookkeeping during shutdown

## 3.1.5

Coordinate with the corrected core class-model type declarations in 3.1.5. Bootstrap runtime behavior is unchanged.

## 3.1.4

- Synchronize package versions and dependency pins at 3.1.4 for the corrected starter release validation. No additional runtime changes in this package.

## 3.1.3

- Accept class models directly in `defineModelListener` while preserving explicit repository listeners and after-commit behavior.

## 3.1.2

- Describe application startup, routing, middleware and service configuration in npm metadata. Align the core peer dependency with 3.1.2.

## 3.1.1

- Synchronize the package version and core peer range for the 3.1.1 application-agent guide release.

## 3.1.0

- Preserve API/web classification when composing unclassified route maps, preventing generated browser pages from leaking into API-only OpenAPI output.
- Allow applications to register model classes without manual repository declarations; preserve after-commit cache invalidation for their derived repositories.
- Expose startup route composition for conventional application route files while retaining middleware, collision detection, tenant boundaries and native Bun responses.

## 3.0.8

Synchronize packages and correct installed starter template discovery. Both generator entrypoints include their selected templates in published packages.
