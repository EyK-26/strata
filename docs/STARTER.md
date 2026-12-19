# Starter

`bunx create-strata my-app` creates an application with the selected layers. Use
arrow keys and Enter in the wizard; Space toggles compatible extras. The wizard asks only
about what the flags leave open: `--tenancy rls` skips the tenancy question. For automated
or repeatable generation, pass `--yes` and explicit options.

If Bun reuses an older cached generator, try `bunx create-strata@latest my-app` from outside an existing project. The explicit tag is optional for normal use.

## Quick start

```sh
bunx create-strata my-app --frontend react --docker --yes
cd my-app
docker compose up -d --wait --wait-timeout 180
bun install
bun run db:migrate
bun run dev
```

The CLI creates a private `.env` with fresh keys for the selected features. Keep
that file out of version control. Use `.env.example` to look up variable names.
Copying it over `.env` replaces your keys with development placeholders.

Bun runs the application; generated projects use TypeScript for checking. Use the
app's scripts or `bun strata <command>` from its directory. The CLI is local to
the application, not a required global installation.

With only `--yes`, defaults are server-rendered React, cookie authentication and no tenancy.
Use `--api-tokens` to include tokens for external clients in a React application.
Both app types always include MFA and email verification. Ordinary users can choose whether to enroll in MFA. Administrators must verify their email and enroll before accessing privileged operations. Use `--registration` to
open public registration. At runtime, `FEATURE_REGISTRATION` controls signup.

Every application uses PostgreSQL. With `--no-docker`, set `DATABASE_URL` and
`MIGRATION_DATABASE_URL` to a PostgreSQL server you run. RLS applications also
need a separate `OPERATIONS_DATABASE_URL`. On a fresh RLS development database,
follow the generated README’s **Run it** instructions to create workspace 1
after migration and before starting the server. Guest routes return 403 without
that workspace even if `/health` succeeds. See [tenancy](TENANCY.md) and
[HTTP test database setup](TESTING.md).

## Layers

| Flag           | Values                           |
| -------------- | -------------------------------- |
| `--frontend`   | `react` (default), `api`         |
| `--api-tokens` | Add external API tokens to React |
| `--passkeys`   | [Optional WebAuthn](PASSKEYS.md) |
| `--tenancy`    | `none`, `rls`                    |
| `--cache`      | `array`, `redis`                 |
| `--queue`      | `sync`, `redis`                  |
| `--mail`       | `log`, `smtp`                    |

Optional integrations include `--scim`, `--metrics`, `--oauth-github`,
`--oidc`, `--saml`, `--billing`, `--webhooks`. Use the corresponding `--no-*` flag to disable
one. Browser sign-in integrations require React. MFA, SCIM and email verification
are available with either frontend. Consult
`bunx create-strata --help` and [integrations](INTEGRATIONS.md).

## Authentication ownership

Choose guards and workspace grants in `src/config/auth.ts`. The app binds its
`User` model and, when selected, `ApiToken` in `src/bootstrap/authDirectory.ts`.
The bootstrap package owns credential lookup, row locking, scoped writes,
guard assembly and encryption codecs. Keep application permissions in the app.
The CLI rejects `--no-mfa` and `--no-email-verification` because either would
prevent an initial administrator from completing setup.

## Add capabilities to a generated app

Run the command you need from the project directory. Start with a clean working tree.

```sh
bunx create-strata install:api
bunx create-strata install:passkeys
bunx create-strata install:oidc
bunx create-strata install:saml
bunx create-strata install:scim
```

API-only apps already use tokens. OIDC and SAML require a React app with
sessions. SCIM provisions accounts independently of sign-in. Review installed
guards in `src/config/auth.ts` and changes to `.env.example`. Set the new
values in your environment, then run `bun install`, `bun run db:migrate` and
`bun run check`. Configure SAML before enabling `FEATURE_SAML`.

Installers compare templates using `strata.layers.json` and the generator
inventory. Keep these files in version control. The installer skips an already
selected capability and preserves existing migrations and `.env` values. It
adds missing settings for the new capability to an existing `.env`. If the file
is missing, run `bun strata env:init` after installation. Resolve duplicate keys
before retrying. If a target has conflicting edits, save the diff, restore its
generated version, install, then reapply and review your changes. Updating
package versions alone never rewrites generated files.

Installation checks the staging filesystem for hard links and renames before
moving originals. Use a single writable filesystem for the project and its
private staging area. If a concurrent change prevents rollback, keep `.strata/install-pending` private.
Its `files.json` lists the paths in order, starting at index zero. Compare each
numbered `.old` backup with the corresponding file and restore your changes before
removing the pending directory and retrying. Backups can contain secrets.

## Docker or local services

| Flag                               | Behavior                                        |
| ---------------------------------- | ----------------------------------------------- |
| `--docker`                         | Generate Compose for required services          |
| `--no-docker`                      | Use locally available services; no Compose file |
| `--docker-services=postgres,redis` | Generate only the selected compatible services  |

A listed service that no selected option uses (for example `mailpit` with `--mail=log`,
or `adminer` without `postgres`) is left out with a warning.

`--yes` does not imply Docker. Add `adminer` explicitly to `--docker-services` for
a PostgreSQL UI; the interactive wizard also offers it, unselected by default. Start the debug
profile with `docker compose --profile debug up -d --wait`. Adminer binds to
`127.0.0.1:8080`. The generated README contains the selected service names and
local credentials. They are for development, not production.

PostgreSQL applications use a restricted runtime role. Migrations/provisioning use
separate administrative credentials. See [PostgreSQL provisioning](POSTGRES-PROVISIONING.md)
and [production configuration](PRODUCTION.md).

## Continuous integration

`--ci github` adds `.github/workflows/ci.yml`. On every push to `main` and every pull
request it installs from the committed `bun.lock`, writes a throwaway `.env` with
`bun strata env:init`, typechecks, checks formatting, creates the database roles on a
PostgreSQL 19 service, runs `bun run db:migrate:test` (and creates workspace 1 with RLS)
and runs `bun test`. Commit the result of `bun strata openapi:generate` and add
`bun strata openapi:check`. Both commands inspect API route declarations with the app's
feature settings and run without live PostgreSQL or Redis. The generated JSON uses the
app's Bun formatting configuration and a relative server URL. Use `openApi` in route
options to reuse a `FormRequest` and JSON resource and to describe custom parameters,
responses, summaries and tags.

For local tests, set `TEST_DATABASE_URL` and `TEST_MIGRATION_DATABASE_URL` to
the same dedicated database on your PostgreSQL server. With RLS, also set
`TEST_OPERATIONS_DATABASE_URL` with its separate operations login. Generated
test database names start with `_strata_` to keep them distinct from generated
development database names. Run `bun run db:migrate:test` before `bun test`.
To include demo accounts in the test database, run `bun strata migrate --test --seed`.
Use the same PostgreSQL hostname spelling for the test runtime, migration and
operations URLs. When you use DNS aliases or proxies, verify that none of the
test URLs reaches a development or deployment database.

## AI coding agents

Every generated application includes `AGENTS.md` with its selected frontend,
auth, tenancy and service choices. It explains where product features
belong, how to use public model/controller APIs, preserve access controls and run
the app's actual commands. React and worker guidance appears only where applicable.
The generated README links to it. Update the guide as your application evolves;
installed versions and current code remain authoritative.

## Find application code

```text
src/
  models/                 Model classes; register.ts lists app models
  http/controllers/       Selected auth, home and integration actions
  http/requests/          Form requests when needed
  policies/               Resource policies when needed
  routes/api.ts           API routes and middleware
  routes/web.ts           Browser routes and middleware
  db/migrations/          Explicit schema changes
  config/                 App configuration
```

Only selected features are emitted; optional folders need not contain placeholders.
Start at a route, follow its controller, then the request, policy and model. Read
bootstrap code when configuring dependencies or lifecycle, not for ordinary CRUD.

```sh
bun strata make:model Product
bun strata make:migration create_products
bun strata make:controller ProductController
bun strata make:request StoreProductRequest
bun strata make:policy ProductPolicy
```

Declare model fields once, register the class, implement its migration and connect
controller actions with explicit validation and authorization. Construct each
controller once with its stable services; its readonly arrow-field actions receive the
request and that request's ports, and validate bodies with a `FormRequest`. Omit unused
request parameters and empty constructors. Ordinary CRUD needs
no repository declaration or forwarding service. Larger features can use
`make:module` and optional `--with-web` scaffolding. See
[application workflow](BUILDING-APPS.md), [database](DATABASE.md), and
[uploads/images](MEDIA.md).

## Accounts, migrations and workers

- User authentication adds models and account routes. Cookie authentication adds
  JSON account endpoints and, in React apps, editable HTML forms and CSS.
- Login forms are empty by default. `bun run db:seed:demo` is explicit and permitted
  only in development/test. Migrations and resets do not implicitly seed accounts.
- Use `auth:provision-admin` for the generated one-time administrator setup instead
  of production demo seeding. See [initial admin](INITIAL-ADMIN.md).
- File migrations live in `src/db/migrations/`; migration history is separate from
  application data. Do not modify already applied migrations.
- Framework schema changes ship as new versioned starter migrations. To upgrade an
  existing app, generate an app with the same options, copy the migrations your app
  lacks into `src/db/migrations/` and run `bun strata migrate`. See
  [schema upgrades](#schema-upgrades).
- Run Redis jobs with `queue:work` and SQL durable listeners with `outbox:work` in
  separate processes using the same application configuration. HTTP startup does not
  start these workers. See [queues](QUEUES.md) and [scheduling](SCHEDULER.md).
- `/health` checks dependency and schema readiness; `/ready` checks dependencies.
  Neither endpoint returns application data. Run migrations before expecting health.

Keep authentication, resource permissions and tenant filters explicit. See [auth](AUTH.md) and
[tenancy](TENANCY.md).

## Updating a 9.0.0 application

Update the CLI, bootstrap and core together. Keep the existing generator
version in `.strata/generator.json`. It identifies the source templates. For
example, to move the application dependencies to the corrected release, run

```sh
bun add @getstrata/core@^9.0.1 @getstrata/bootstrap@^9.0.1 @getstrata/cli@^9.0.1
bun run check
```

Check the resolved versions in `bun.lock` and commit it with `package.json`.
Existing `^9.0.0` declarations also admit 9.0.1, but a frozen lockfile can
still pin 9.0.0. Installers support stable same-major exact, caret and tilde
framework versions. A new capability can add its dependencies while preserving
your scripts and other dependencies. Resolve conflicting versions first.

Review these application-owned files before running migrations.

- In `.env`, `.env.example` and `.github/workflows/ci.yml`, check
  `TEST_DATABASE_URL`, `TEST_MIGRATION_DATABASE_URL` and, with RLS,
  `TEST_OPERATIONS_DATABASE_URL`. Older projects used a name such as
  `shop_test`, which can also be another project's development database.
  Fresh starters reserve `_strata_<prefix>_<hash>_test`. Installation keeps
  existing names. Verify the actual database and server behind every role,
  including poolers, direct endpoints and DNS aliases. The migration login
  uses the runtime database name even when its URL names a maintenance database.
  PostgreSQL logins and memberships are shared across a cluster. Use separate
  roles or clusters when tests must never affect development credentials.
  If a name conflicts, configure a new disposable target and migrate it before
  testing. Keep existing databases intact.
- In `src/db/seed.ts`, the stock 9.0.0 demo seed calls
  `ensureAppDatabase({ provision: true, environment })` a second time after
  migrations. If the seed still matches the stock implementation, remove
  that call and its unused import. Run `bun run db:migrate` before standalone
  `bun run db:seed:demo`, or use `bun run db:migrate --seed`. Keep any
  application-specific setup your seed requires.
- For local RLS applications, compare `src/bootstrap/ensureDatabase.ts`
  with a fresh starter. Forward the optional `beforeMigration` flag to
  `ensureDatabase` so table and sequence grants run against the finished
  schema only. The operations login is still checked before schema changes.
  In older first-workspace examples, import `createBunSqlPool` from
  `@getstrata/core/database/bunSql` and use `createBunSqlPool({ url })`
  to pin the operations database even when `PGDATABASE` is set.

## Schema upgrades

A newly generated app includes every versioned starter migration. `0001_starter_schema`
creates the current schema; later migrations add what came after it:

- `0014_encryption_rotation` (apps with user accounts): the checkpoint table of
  `bun strata encryption:rotate`, which encrypts existing addresses after
  `FEATURE_FIELD_ENCRYPTION` is turned on and re-encrypts data after a key rotation.

## React pages and JSON APIs

The default starter renders React on Bun. Run `bun install` in the app root and
start the app with `bun run dev`. Edit `resources/js/Pages/Home.tsx` to change
the home page and `resources/js/Layouts/App.tsx` to change the shared layout.

Use `bun strata make:view orders/index` to add a page. A controller can return
`this.views.render('orders/index', { orders }, { request })`. The app's
`resources/js/render.tsx` renders the page to HTML on the server. Forms work
with JavaScript disabled. Cookie authentication uses HttpOnly sessions and CSRF
tokens for writes.

Choose `--frontend=api` for JSON endpoints with opaque bearer tokens. The API
starter omits React dependencies and the browser session secret.

Generated configuration keeps local database defaults in `src/config/app.ts`; database commands reuse that configuration. Tenancy is selected there rather than through `TENANCY_DRIVER` in `.env`. The environment example contains selected integrations only. SAML requires React with cookie authentication and `--saml`; configure its IdP settings and then enable `FEATURE_SAML=true`.

Use `bun run format` or `bun run format:check` with the generated Bun version. The CLI formats the new project before creating `.env`. Capability installers format temporary copies of the templates to check for local edits. They never run the formatter on your working tree. Direct template rendering remains deterministic and starts no formatter. `.editorconfig` fixes basic whitespace locally. `strata.layers.json` records generation choices and `.strata/generator.json` records the inventory version, CLI formatter and generated paths.
