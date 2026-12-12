# Strata

Laravel-inspired application structure and developer experience, built for
TypeScript and Bun. Strata combines named models, controllers, requests, policies,
migrations and jobs with Bun's native HTTP, SQL, file, image and build capabilities.

## Create an application

Install [Bun](https://bun.sh) **1.4.4 or later**. The framework repository and its
Docker stages use the version in [.bun-version](.bun-version). Generated apps
carry their own runtime and Docker pins.

Strata apps use PostgreSQL. This HTML starter runs PostgreSQL in a Docker Compose
container:

```sh
bunx create-strata my-app --frontend react --auth cookie --docker --yes
cd my-app
cp .env.example .env
docker compose up -d --wait --wait-timeout 180
bun install
bun run db:migrate
bun run dev
```

Read the generated README for your selected configuration. Demo data is opt-in via
`bun run db:seed:demo` and is restricted to development/test environments. Replace
development secrets before deployment.

Run `bunx create-strata my-app` for the interactive wizard. The default starter
renders React pages on the server and includes cookie authentication. Choose
`--frontend=api` for a JSON API. Both options support tenancy, cache, queue, mail
and optional integrations. To run without Docker, point `DATABASE_URL` at your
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
| Models, relationships and migrations | [Database](docs/DATABASE.md)                                                             |
| Authentication and access control    | [Auth](docs/AUTH.md), [tenancy](docs/TENANCY.md), [initial admin](docs/INITIAL-ADMIN.md) |
| Uploads, images and storage          | [Media](docs/MEDIA.md), [storage](docs/STORAGE.md)                                       |
| Background work                      | [Queues](docs/QUEUES.md), [scheduler](docs/SCHEDULER.md)                                 |
| External services and deployment     | [Integrations](docs/INTEGRATIONS.md), [production](docs/PRODUCTION.md)                   |
| Upgrading between major versions     | [Upgrading](docs/UPGRADING.md)                                                           |

## Packages

Package version: **6.0.0** (this checkout; publication is tracked on npm).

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

The test suite exercises real PostgreSQL behavior and generated
applications installed from candidate packages.

Without Docker, `bun run validate:static` runs the type, format, lint, import-boundary
and version checks, and `bun run test:tooling` runs the release, bump and tooling script
tests (about a second, no database needed). `bun run verify:exports` builds the core
package and checks that every declared export exists in the built JavaScript (a few
seconds). The pre-push hook always runs all three and adds `validate:host` when Docker is
reachable. Locally, tests whose services are missing are skipped with a
reason; CI (`CI=true`) always runs them.

To release, run `bun run bump <version> --notes "..."`, push the commit to `main`, then
push the matching `v<version>` tag (`bun run release:check v<version>` checks it first).
The tag can be pushed right away: the release waits for the `CI` and `Security` runs on
`main` at that exact commit and publishes only if both pass, without repeating the suite.

`bun run unit` runs the unit suite in one process; `bun run unit:parallel` uses one worker
per CPU core (about 1.5× faster on four cores). The unit, integration and tooling commands
pass `--isolate`, which gives each file a fresh module registry: some tests replace modules
with `mock.module()`, and Bun's `mock.restore()` does not undo that. Isolation reruns the
test preloads for every file, so these commands reset the fixture database once
(`scripts/reset-test-fixture.ts`) and set `SKIP_FIXTURE_TEST_BOOTSTRAP=1`. The reset runs
with your `APP_ENV` (`test` when unset), never in production, and only on a database whose
name is `test` or `testing` or ends in `_test` or `_testing`
(`STRATA_ALLOW_TEST_DB_RESET=1` lifts the name rule). It checks this before connecting, and
`SKIP_FIXTURE_TEST_BOOTSTRAP=1` set by you skips it. CI runs
`bun run test:coverage`, which isolates as well and uses two workers. The end-to-end
runners do not isolate.

MIT licensed.
