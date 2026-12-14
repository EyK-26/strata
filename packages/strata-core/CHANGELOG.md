# @getstrata/core changelog

## 7.0.0

- Reject empty query operators and apply repository transformations to supported bulk writes. Use the database model subpath for advanced plain model construction.
- Stage application queue dispatch until commit. Use short tenant database callbacks in signed jobs. In-process cron reports failures and continues running.
- Unknown roles receive no implicit grants. Pass the application environment explicitly to tenancy helpers.
- Import pool construction, connection creation and connection context helpers from their dedicated database subpaths.
- Use PostgreSQL for persistence and Redis Streams for distributed jobs. Start with a fresh schema and drain old queues before upgrading.
- Keep transaction ownership explicit. Query and relationship operations use the current database session. Cache invalidation and queue replay respect application and tenant boundaries.
- Use named, expiring token scopes, live account checks and Bun Argon2id for new passwords. Import low-level utilities from their documented subpaths.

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

Align the package version with the Strata 3.8.0 workspace release.

## 3.7.0

Align the package version with the Strata 3.7.0 workspace release.

## 3.6.0

Use the shared `apiPrefix(environment)` normalizer for OpenAPI configuration and application route composition.

## 3.5.0

Align the core version with the Strata 3.5.0 bootstrap, CLI, and starter.

## 3.4.0

Align the core version with the Strata 3.4.0 bootstrap and starter packages.

## 3.3.0

Align the core package version with the bootstrap and CLI tenancy additions.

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

Fix published class-model type exports so inferred fields and strict model/repository contracts remain intact in installed applications.

## 3.1.4

- Synchronize package versions and dependency pins at 3.1.4 for the corrected starter release validation. No additional runtime changes in this package.

## 3.1.3

- Coordinate package versions at 3.1.3; core runtime behavior is unchanged.

## 3.1.2

- Clarify the npm description around Laravel-inspired Bun and TypeScript application development. Synchronize packages at 3.1.2.

## 3.1.1

- Synchronize the package version for the 3.1.1 application-agent guide release and update public documentation.

## 3.1.0

- Simplify public documentation and consumer guides.
- Add bounded streaming multipart uploads and a single-use `UploadedFile` with explicit storage, cancellation and partial-write cleanup. The buffered helper uses the same bounded parser; both paths validate supported binary signatures and UTF-8 text. Multipart helpers now reject extra files and malformed framing; see docs/MEDIA.md for adoption details.
- Add native Bun image transforms with typed size/fit/format/quality options, input-format verification and decode/output limits. Preserve the existing resize helper's output selection and enlargement behavior.
- Add class-based model authoring with one typed field declaration, inferred record types, instance relationship methods and application-owned default repositories. Preserve low-level definition APIs and explicit session/transaction selection.
- Add typed class relationship results, model-targeted effects and immutable table metadata access without global connection state. Keep neutral definition factories independent of the ORM implementation.

### Adoption

Existing low-level model definitions remain supported. New class models must be registered in the application's model list; package installation does not rewrite app files. Upload helpers now accept one file and validate declared content types against supported signatures/UTF-8 text. Read [upload limits and migration guidance](https://github.com/EyK-26/strata/blob/main/docs/MEDIA.md) before adopting stricter validation.

## 3.0.8

Synchronize packages and correct installed starter template discovery. Both generator entrypoints include their selected templates in published packages.
