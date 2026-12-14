# @getstrata/cli changelog

## 7.0.0

- Generated module policies deny access until configured. Configure grants and policies for reads as well as writes.
- Specify the event when running `make:listener`. Factory and job generation respect conventional suffixes.
- Scaffold middleware, events, notifications, mail, seeders, providers, commands, resources, tests, rules, exceptions and observers. Bundle related files with `make:model Product -mfsc --resource`.
- Run the local CLI with `bun strata`. Generate controllers, typed requests, model relationships, policies and modules for the installed application.
- Use PostgreSQL migration commands and explicit operations credentials for privileged RLS work. Provision the first administrator with `auth:provision-admin` and password input on stdin.
- Use Streams worker and quarantine commands for distributed queues. Drain old jobs before upgrading.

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

Align the package version and framework peer dependencies with the Strata 3.8.0 workspace release.

## 3.7.0

Fix `queue:retry` to replay through the configured queue with the saved job ID, payload, and handoff. If the configured queue cannot replay the job, the command leaves the failed-job record available for recovery.

## 3.6.0

Require both the create ability and the resource policy on generated module POST routes. Use the boot API prefix for generated `--with-web` API routes.

Generate request-scoped controllers for `make:module --rls` with the existing validation, authorization, and tenant behavior.

## 3.5.0

Generated projects target Strata 3.5.0.

## 3.4.0

Generated projects target Strata 3.4.0 and use React Router 7.18.7 in the React frontend template.

## 3.3.0

Add `make:module --rls` to generate API routes, a model, validation, a deny-by-default policy and a reviewable migration for a new PostgreSQL tenant-owned table.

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

Coordinate the CLI dependency pins with the corrected core class-model type declarations in 3.1.5. CLI runtime behavior is unchanged.

## 3.1.4

- Synchronize package versions and dependency pins at 3.1.4 for the corrected starter release validation. No additional runtime changes in this package.

## 3.1.3

- Generate class-based model listeners instead of missing repository imports; reject missing models before writing files.
- Avoid duplicate Job suffixes, emit the required static override, and point model registration guidance at the generated app registry.
- Reject automatic CRUD modules that would ignore selected tenancy or require disabled views before writing files.

## 3.1.2

- Describe application servers, scaffolding, migrations, workers and scheduling in npm metadata. Align peer dependencies with 3.1.2.

## 3.1.1

- Align core/bootstrap peer ranges with 3.1.1 so generated applications use the coordinated package set.

## 3.1.0

- Generate concise model classes and infer factory/record types without table, interface or repository companion files.
- Add `make:controller`; align requests and policies with `src/http/requests` and `src/policies`. Optional domain modules emit named controllers and retain secured CRUD, cache and route-model-binding behavior.

## 3.0.8

Synchronize packages and correct installed starter template discovery. Both generator entrypoints include their selected templates in published packages.
