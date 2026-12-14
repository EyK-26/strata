# @getstrata/bootstrap changelog

## 7.0.0

- Pin administrative PostgreSQL connections to the configured database and check the target before schema changes.
- Use one role resolver and shared account mail workflows for HTML and API clients. Configure SCIM through the authentication integration.
- Use `createHttpKernel` for routes and `defineApp` for application assembly.
- Use `@getstrata/bootstrap/auth/passkeys` for account-scoped challenges and WebAuthn verification with the application’s SimpleWebAuthn dependency.

- Use `defineAuth` for guard selection, `applicationRoutes` for route composition, `readyAfterMigration` for readiness and `testEnvironment` to isolate HTTP test connections.
- Configure HTTP, commands and workers through one application definition. Providers and resources belong to the application that created them.
- Use active workspace memberships and application-owned grants for tenant authorization. Verified owners and administrators with MFA can manage their workspace. Signed user jobs can recheck access at execution.
- Register scheduled tasks only when enabled. Use the same request policies for routing, validation and OpenAPI.

Review the [7.0 upgrade guide](https://github.com/EyK-26/strata/blob/main/docs/UPGRADING.md) before deploying.

## 6.0.0

Force-deleted listeners are typed with the { id } key they receive; smaller type tightenings; see docs/UPGRADING.md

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
