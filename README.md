# Strata

Laravel-inspired application structure and developer experience, built for
TypeScript and Bun. Strata combines named models, controllers, requests, policies,
migrations and jobs with Bun's native HTTP, SQL, file, image and build capabilities.

## Create an application

Install [Bun](https://bun.sh). The framework repository and its Docker stages use
the version in [.bun-version](.bun-version). Generated apps carry their own runtime
and Docker pins. Use the generated project’s pinned version for its scripts.

Strata apps use PostgreSQL. The following command creates a server-rendered React application and starts PostgreSQL with Docker Compose.

```sh
bunx create-strata my-app --frontend react --docker --yes
cd my-app
docker compose up -d --wait --wait-timeout 180
bun install
bun run db:migrate
bun run dev
```

Review the private `.env` created by the CLI and the generated README for your selected configuration. Demo data is opt-in via
`bun run db:seed:demo` and is restricted to development/test environments. Replace
development secrets before deployment.

Run `bunx create-strata my-app` for the interactive wizard. The default starter
renders React pages on the server and includes cookie authentication. Choose
`--frontend=api` for a JSON API with opaque tokens. Add `--api-tokens` to a React
app for external clients. Both options support tenancy, cache, queue, mail
and optional integrations. MFA and email verification are included by default.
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
| Upgrading between major versions     | [Upgrading](docs/UPGRADING.md)                                                           |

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

With those services running, `bun run validate:focused` builds the packages, runs
static checks, runs the unit and integration suites affected since `origin/main`,
and checks a generated Docker app through a Redis restart. Fetch `origin/main`
before comparing branches. The focused run needs a disposable test database
when integration tests are selected. Run `bun run validate:host` for full coverage,
generated package checks and all end-to-end tests.

Without Docker, `bun run validate:static` runs the type, format, lint, import-boundary
and version checks, and `bun run test:tooling` runs the release, bump and tooling script
tests without database services. `bun run verify:exports` builds the core
package and checks declared exports against the built JavaScript. The pre-push
hook always runs those checks and adds `validate:host` when Docker is
reachable. Database and Redis suites require running services and test credentials.

To release, run `bun run bump <version> --notes "..."`, push the commit to `main`, then
push the matching `v<version>` tag (`bun run release:check v<version>` checks it first).
The release waits for the `CI` and `Security` runs on
`main` at that exact commit and publishes only if both pass, without repeating the suite.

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
