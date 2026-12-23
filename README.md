# Strata

Laravel-inspired application structure and developer experience, built for
TypeScript and Bun. Strata combines named models, controllers, requests, policies,
migrations and jobs with Bun's native HTTP, SQL, file, image and build capabilities.

## Upgrading an application

Strata 10.0.0 is the first maintained baseline. For an older prototype, start
with a fresh app and database and port your code and data. Historical npm
messages pointing to 9.x predate this policy. Follow the [upgrade guide](docs/UPGRADING.md)
for the supported versions, database steps and read-only starter comparison.

## Create an application

Install [Bun](https://bun.sh). The framework repository and its Docker stages use
the version in [.bun-version](.bun-version). Generated apps carry their own runtime
and Docker pins. Use the generated project’s pinned version for its scripts.

Strata requires PostgreSQL 19 or newer: later 19.x releases and later majors such as PostgreSQL 20 are accepted, and the application server and the database commands (provisioning, migrations) refuse an older server before doing anything else. Generated Compose projects and release qualification use the `postgres:19.0` image, the oldest qualified release. The following command creates a server-rendered React application and starts PostgreSQL with Docker Compose.

```sh
bunx create-strata my-app --frontend react --docker --yes
cd my-app
docker compose up -d --wait --wait-timeout 180
bun install
bun run db:migrate
bun run dev
```

Run `bun strata make:resource Product --crud` to generate a registered CRUD module.
Review the migration and implement the policy before enabling access. See the
[generator guide](docs/GENERATORS.md) and [HTTP contracts](docs/BUILDING-APPS.md)
for validation, response fields and client types.

Generated modules deny access until your application grants the required abilities
and implements the action policies. See [module authorization](docs/GENERATORS.md)
for the configuration steps. [Queue dispatch](docs/QUEUES.md) waits for an owned
database transaction to commit by default.

Review the private `.env` created by the CLI and the generated README for your selected configuration. Demo data is opt-in via
`bun run db:seed:demo` and is restricted to development/test environments. Replace
development secrets before deployment.

Run `bunx create-strata my-app` for the interactive wizard. The default starter
renders React pages on the server and includes cookie authentication. Choose
`--frontend=api` for a JSON API with opaque tokens. Add `--api-tokens` to a React
app for external clients. Both options support tenancy, cache, queue, mail
and optional integrations. Every starter includes MFA and email verification.
Enable public signup with `--registration`. To run without Docker, point `DATABASE_URL` at your
PostgreSQL server.
See [starter options](docs/STARTER.md).

## Familiar application code

```text
src/
  models/                 Model classes and registration
  http/controllers/       Request handlers
  http/requests/          Input validation and authorization
  policies/               Resource access rules
  routes/api.ts           API routes and middleware
  routes/web.ts           Browser routes and middleware
  db/migrations/          Database schema changes
  config/                 Application configuration
```

Files are generated for selected features or created with `make:*` commands;
optional directories need not exist in a new app. Domain modules are available
when a larger application benefits from grouping a feature together.

```ts
import { defineModel, field } from '@getstrata/core/database/model';

export class Note extends defineModel({
	table: 'notes',
	fields: { id: field.number(), body: field.string() },
}) {
	static $fillable = ['body'] as const;
	static $timestamps = false;
}
```

Register the class in `src/models/register.ts` and create its table with a migration.
In a business handler, `await Note.findOrFail(id)` selects the current session.
Use `Note.where({ body: 'draft' }).get()` for a collection. In a tenant application
the workspace policy selects the transaction first. See the [database guide](docs/DATABASE.md)
for explicit session selection and [upgrading](docs/UPGRADING.md) for breaking changes.

Start with [building an application](docs/BUILDING-APPS.md). Prefer focused package
imports such as `@getstrata/core/database/model` over the root barrel.

## Guides

| Task                                 | Guide                                                                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| Generate an app or feature           | [Starter](docs/STARTER.md), [application workflow](docs/BUILDING-APPS.md)                |
| Generate and test a resource         | [Generators](docs/GENERATORS.md), [testing](docs/TESTING.md)                             |
| Inspect an application               | [CLI](packages/strata-cli/README.md), [runtime metrics](docs/RUNTIME-METRICS.md)         |
| Models, relationships and migrations | [Database](docs/DATABASE.md), [ORM reference](docs/ORM-REFERENCE.md)                     |
| Authentication and access control    | [Auth](docs/AUTH.md), [tenancy](docs/TENANCY.md), [initial admin](docs/INITIAL-ADMIN.md) |
| Uploads, images and storage          | [Media](docs/MEDIA.md), [storage](docs/STORAGE.md)                                       |
| Background work                      | [Queues](docs/QUEUES.md), [scheduler](docs/SCHEDULER.md)                                 |
| External services and deployment     | [Integrations](docs/INTEGRATIONS.md), [production](docs/PRODUCTION.md)                   |

The [public API catalog](docs/API-REFERENCE.md) lists the supported package import
paths. Installed TypeScript declarations provide complete type signatures.

## Packages

Package version: **16.0.0** (this checkout; publication is tracked on npm).

| Package                | Purpose                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `@getstrata/core`      | Runtime, HTTP, authentication, database, jobs, storage and media |
| `@getstrata/bootstrap` | Application composition, providers and HTTP startup              |
| `@getstrata/cli`       | Application lifecycle, migrations, workers and scaffolding       |
| `@getstrata/starter`   | Configurable application generator                               |
| `create-strata`        | Convenient generator entrypoint for `bunx`                       |

The five packages use one coordinated version. See their changelogs for the next
release and [npm](https://www.npmjs.com/package/@getstrata/core) for published versions. See [upgrading](docs/UPGRADING.md) for the application, package and schema version contracts.
Installing an update does not rewrite an existing application's generated files.

Published libraries use caret ranges for runtime dependencies and peers, starting
at the versions in `bun.lock`. Caret ranges below 1.0 stay within the tested minor
for dependencies such as the OpenTelemetry HTTP exporter and `@xmldom/xmldom`.
Generated applications declare the optional SAML and WebAuthn peers only when
those capabilities are selected. Framework packages ship together on one major
so applications load one copy of each framework class. Workspace tools use
minimum versions. `bun run verify:versions` checks these ranges.

## AI-assisted application development

Every new application includes its own `AGENTS.md`, tailored to the selected stack.
It guides coding agents through models, controllers, requests, policies, migrations,
authorization and the application's available commands. Keep it current as the app
changes. It describes building your product using Strata's installed public APIs.

## Contributing

This checkout develops the framework. Use its package scripts and CI configuration
for validation; create a separate generated app when building a product.

```sh
bun install
docker compose up -d postgres redis --wait
bunx playwright install chromium
bun run validate:host
```

The Compose PostgreSQL service creates the `strata_fixture_test` (framework fixture)
and `strata_test` (application and RLS) databases from `scripts/postgres-init` when its
volume is first created. Those scripts do not run on an existing volume, so recreate it
with `docker compose down -v` after they change.

With those services running, `bun run validate:focused` builds the packages, runs
static checks, runs the unit and integration suites affected since `origin/main`,
and checks a generated Docker app through a Redis restart. Fetch `origin/main`
before comparing branches. The focused run needs a disposable test database
when integration tests are selected. Run `bun run validate:host` for full coverage,
generated package checks and all end-to-end tests.

The Compose `redis` service runs Redis 8.12.0 (`redis:8.12.0-alpine`), the oldest release
Strata supports, so the local suites and CI test the minimum. The production Compose file
and generated apps run the latest 8.12 patch (`redis:8.12-alpine`).

CI runs every job for code changes. A change that touches only Markdown at the root or
under `docs/` runs the build, static checks and unit suite and skips the service-backed
jobs; `scripts/ci-change-scope.ts` decides, and anything it cannot classify runs in full.
The security scan runs for every change. A newer push to a pull request cancels the older
run; runs on main always finish.

Without Docker, `bun run validate:static` runs the type, format, lint, import-boundary
and version checks, and `bun run test:tooling` runs the release, bump and tooling script
tests without database services. `bun run verify:framework` builds the core
package and checks declared exports against the built JavaScript. The pre-push
hook runs the static checks, the tooling tests, the package builds with the export
check, and the unit suite; none of them needs services. The service-backed suites run
in CI, or locally with `bun run test:related` or `bun run validate:host`. Database and
Redis suites require running services and test credentials.

### Qualify a release

CI runs the full suite on every commit to main, and the release waits for it. Two
heavier consumer checks run only by hand: after `bun run build:packages`, with
disposable Compose services, `bun run verify:consumers:built` exercises the packed
commercial storefront and the installed pairwise profiles, using the fixture settings
in `scripts/with-host-env.sh`.

Prepare version changes with `bun run bump <version> --notes "..."` only if
needed. The release workflow checks the tag against the package versions and
skips versions that are already on npm.

1. Push the version commit to main and let CI and Security finish.
2. Tag that commit and push the tag (`git tag v<version> <commit>`, then
   `git push origin v<version>`). Pushing the tag starts publication.
3. The release workflow's `main-ci` job waits for successful push runs of CI and
   Security on the tagged commit and stops before anything is published if either
   failed or never ran. If the main push used `[skip ci]`, push an unskipped commit
   through the approved main-branch process and tag that one instead; a PR run or
   a different commit cannot qualify the tag.

### Individual tests

`bun run unit` runs the service-free unit suite. Use `bun run unit:parallel` to
run those files concurrently. `bun run integration` exercises the service-backed
tests. It resets the fixture once before running the isolated test files.

Use disposable test databases. Each reset checks the environment and target
database name. See `scripts/reset-test-fixture.ts` and `src/db/fixtureSchemaOwner.ts`
for the complete checks.

`bun run test:coverage` runs both suites in isolated workers. Set
`STRATA_TEST_WORKERS` to a number from 1 to 4. The default is 2. The first worker
uses your PostgreSQL and Redis fixtures. Additional workers use disposable
Docker services with their own fixtures.

The coverage check requires full function and line coverage of non-exempt runtime
code in `src`. Declaration files and pure type modules need no runtime coverage.
The CLI and starter have separate per-file coverage checks. Installed application
tests also exercise generated code against the built packages.

Regenerate the public import catalog offline with
`bun scripts/generate-api-reference.ts`, or compare it with `--check`.

MIT licensed.
