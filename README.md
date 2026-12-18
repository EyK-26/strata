# Strata

Laravel-inspired application structure and developer experience, built for
TypeScript and Bun. Strata combines named models, controllers, requests, policies,
migrations and jobs with Bun's native HTTP, SQL, file, image and build capabilities.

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
Inside an owned database session, use `database.model(Note)` or
`transaction.model(Note)`. Add relationship methods to the class. Ordinary models
need no separate repository or repeated row interface. Controllers receive explicit
capabilities; request sessions and tenant identities stay within their execution.

Start with [building an application](docs/BUILDING-APPS.md). Prefer focused package
imports such as `@getstrata/core/database/model` over the root barrel.

## Guides

| Task                                 | Guide                                                                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| Generate an app or feature           | [Starter](docs/STARTER.md), [application workflow](docs/BUILDING-APPS.md)                |
| Models, relationships and migrations | [Database](docs/DATABASE.md), [ORM reference](docs/ORM-REFERENCE.md)                     |
| Authentication and access control    | [Auth](docs/AUTH.md), [tenancy](docs/TENANCY.md), [initial admin](docs/INITIAL-ADMIN.md) |
| Uploads, images and storage          | [Media](docs/MEDIA.md), [storage](docs/STORAGE.md)                                       |
| Background work                      | [Queues](docs/QUEUES.md), [scheduler](docs/SCHEDULER.md)                                 |
| External services and deployment     | [Integrations](docs/INTEGRATIONS.md), [production](docs/PRODUCTION.md)                   |

The [public API catalog](docs/API-REFERENCE.md) lists the supported package import
paths. Installed TypeScript declarations provide complete type signatures.

## Packages

Package version: **7.0.0** (this checkout; publication is tracked on npm).

| Package                | Purpose                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `@getstrata/core`      | Runtime, HTTP, authentication, database, jobs, storage and media |
| `@getstrata/bootstrap` | Application composition, providers and HTTP startup              |
| `@getstrata/cli`       | Application lifecycle, migrations, workers and scaffolding       |
| `@getstrata/starter`   | Configurable application generator                               |
| `create-strata`        | Convenient generator entrypoint for `bunx`                       |

The five packages use one coordinated version. See their changelogs for the next
release and [npm](https://www.npmjs.com/package/@getstrata/core) for published versions.
Installing an update does not rewrite an existing application's generated files.

Every third-party requirement is a minimum with no upper bound: `>=` the release the
repository's `bun.lock` resolves and CI tests, so later patch, minor and major releases
are accepted. The framework packages are the exception: they require each other at
`^<version>`, because they ship together and an install must hold one copy of each
framework class. `bun run verify:versions` enforces both rules.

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

The Compose `redis` service, the production Compose file and generated apps run Redis 8.12
(`redis:8.12-alpine`). Strata requires Redis 8.12 or newer, so CI also runs the integration
suites that use Redis against Redis 8.12.0 (`redis:8.12.0-alpine`), the oldest supported release. To do the same locally, stop the `redis` service (both bind port 6379),
then run `docker compose --profile redis-minimum up -d redis-minimum --wait` and
`scripts/with-host-env.sh bun scripts/related-tests.ts --redis --run`.

CI runs every job for code changes. A change that touches only Markdown at the root or
under `docs/` runs the build, static checks and unit suite and skips the service-backed
jobs; `scripts/ci-change-scope.ts` decides, and anything it cannot classify runs in full.
The security scan runs for every change. A newer push to a pull request cancels the older
run; runs on main always finish.

Without Docker, `bun run validate:static` runs the type, format, lint, import-boundary
and version checks, and `bun run test:tooling` runs the release, bump and tooling script
tests without database services. `bun run verify:exports` builds the core
package and checks declared exports against the built JavaScript. The pre-push
hook always runs those checks and adds `validate:host` when Docker is
reachable. Database and Redis suites require running services and test credentials.

### Qualify a release

Use `bun run release:qualify` with disposable Compose services. It performs a
frozen install, runs the full host suite and exercises the packed commercial
storefront and installed pairwise profiles. After a successful host run on
the same build, use `bun run verify:consumers:built` to repeat just those two
consumer checks. Both commands use the fixture settings in
`scripts/with-host-env.sh`.

Prepare version changes with `bun run bump <version> --notes "..."` only if
needed. `bun run release:check v<version> --check-npm` verifies package and
registry conditions. GitHub admission is a separate step.

1. Fetch `origin/main` and check out its exact commit in a clean working tree.
2. Run `bun run release:admission v<version>` with a read-only `GITHUB_TOKEN`
   for Actions in `EyK-26/strata`. This checks package versions, npm availability
   and both successful GitHub push runs on main at HEAD. It does not start workflows.
3. If the main push used `[skip ci]`, wait for available Actions capacity.
   A maintainer can then push an unskipped qualification commit through the
   approved main-branch process. An empty commit preserves the tested tree.
   Verify the tree, wait for both CI and Security, then repeat admission for the
   **new** SHA. A PR run or a different commit cannot qualify the tag.
4. Only after admission succeeds should the maintainer tag the exact printed
   commit. Pushing the tag starts publication. The release workflow checks
   both runs again.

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
