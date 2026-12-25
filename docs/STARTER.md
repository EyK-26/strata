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
open public registration (`registration: true` in `src/config/auth.ts`).

Every application uses PostgreSQL. With `--no-docker`, set `DATABASE_URL` and
`MIGRATION_DATABASE_URL` to a PostgreSQL server you run. RLS applications also
need a separate `OPERATIONS_DATABASE_URL`. On an empty development or test
database, `bun strata migrate` or `bun strata migrate --test` creates workspace
1 and no accounts. When deploying to production, create an approved workspace
explicitly with `bun strata workspace:create <slug>` and configure its host
mapping. See [tenancy](TENANCY.md) and [test database setup](TESTING.md).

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

`src/config/auth.ts` names the `User` model, the guards and each account
capability; the framework serves the routes and owns the other account models,
credential lookup, row locking, scoped writes, encryption codecs and HTTP
handlers. The app keeps its pages, permissions and its own routes. See
[authentication](AUTH.md#named-guards).
Every generated app with accounts includes MFA and email verification, which an
initial administrator needs to complete setup.

## Add capabilities to a generated app

Every capability belongs to accounts, so the definition must have `auth`. Run `bun strata install` in the project directory to see each capability and
whether it is on. Add one by name:

```sh
bun strata install api-tokens
bun strata install passkeys
bun strata install github
bun strata install oidc
bun strata install saml
bun strata install scim
bun strata install billing
bun strata install webhooks
```

The command does four things, and nothing else:

- adds the optional package the capability loads, with `bun add`;
- appends the settings it lacks to `.env.example` and to an existing `.env`,
  never changing a line that is there;
- switches the capability on: in `src/config/auth.ts`, or in `src/app.ts` for
  `billing` and `webhooks`;
- writes the migration for `billing` and `webhooks`, and for `scim` in an app
  without tenancy (the workspace table SCIM needs).

It then prints what is left: settings to fill in, and `bun strata migrate` when
it wrote a migration. Running it again changes nothing. When `bun add` fails,
nothing else changes. When the property in the file is not a plain
literal, or is missing, the file is left alone and the command prints the line
to add. `github`, `oidc` and `saml` sign in through the browser, so they need
the React frontend and the `session` guard.

You can also edit `src/config/auth.ts` by hand: a flag, its package and its
settings are all a capability needs.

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
development database names. Run `bun run db:migrate:test` before `bun test`, and
`bun run db:fresh:test` after editing a migration that already ran there.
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
  models/                 Model classes
  http/controllers/       The home page and your actions
  http/requests/          Form requests when needed
  policies/               Resource policies when needed
  routes/api.ts           API routes and middleware
  routes/web.ts           Browser routes and middleware
  db/migrations/          Explicit schema changes
  config/                 App configuration
```

Only selected features are emitted; optional folders need not contain placeholders.
Start at a route, follow its controller, then the request, policy and model. Read
`src/app.ts` and `src/providers` when configuring dependencies or lifecycle, not for
ordinary CRUD.

```sh
bun strata make:model Product -m
bun strata make:controller ProductController
bun strata make:request StoreProductRequest
bun strata make:policy ProductPolicy
```

Add `--fields="name:string,price:decimal"` to declare the columns, and run
`bun strata model:check` after changing the schema. See
[fields and model drift](GENERATORS.md#declare-the-fields).

The `-m` option writes the create migration. Omit it if you already have
one, including a migration from `make:migration create_products`.
Declare model fields once, register the class, review the migration and connect
controller actions with explicit validation and authorization. Construct each
controller once with its stable services; its readonly arrow-field actions receive the
request and any required ports, and validate bodies with a `FormRequest`. Omit unused
request parameters and empty constructors. Ordinary CRUD uses
the model directly. Larger features can use
`make:module` and optional `--web` scaffolding. See
[application workflow](BUILDING-APPS.md), [database](DATABASE.md), and
[uploads/images](MEDIA.md).

## Accounts, migrations and workers

- User authentication adds models and account routes. Cookie authentication adds
  JSON account endpoints and, in React apps, editable HTML forms and CSS.
- Login forms are empty by default. `bun run db:seed` is explicit and permitted
  only in development/test. Migrations and resets do not implicitly seed accounts.
- Use `auth:provision-admin` for the generated one-time administrator setup instead
  of production demo seeding. See [initial admin](INITIAL-ADMIN.md).
- File migrations live in `src/db/migrations/`; migration history is separate from
  application data. Do not modify already applied migrations.
- Run `bun run db:migrate` to apply pending migrations.
- Run Redis jobs with `queue:work` and SQL durable listeners with `outbox:work` in
  separate processes using the same application configuration. HTTP startup does not
  start these workers. See [queues](QUEUES.md) and [scheduling](SCHEDULER.md).
- `/health` and `/ready` check dependencies and the migration inventory.
  `/live` reports HTTP liveness before migrations.

Keep authentication, resource permissions and tenant filters explicit. See [auth](AUTH.md) and
[tenancy](TENANCY.md).

### The framework schema

`src/db/migrations/0001_framework.ts` calls `createFrameworkSchemaMigration` from
`@getstrata/core/database/migrations`. It creates the tables the framework writes:
`failed_job`, `audit_log` and the two outbox tables, isolated per workspace when
`rls` is `true`. Rollback refuses while they hold failed jobs, audit entries or
undelivered events; `migrate:fresh` drops them.

### The account schema

`src/db/migrations/0002_account_schema.ts` calls `createAccountSchemaMigration`
with the tenancy the app was generated for (`rls`, and `scim` for SCIM without
tenancy). The literal stays in the migration: a migration keeps its meaning when
configuration changes. An application whose tenancy disagrees with it is refused
by `migrate`, `doctor` and HTTP boot.

The schema holds every account table, so a capability switched on in
`src/config/auth.ts` needs no migration. The exception is SCIM in an app without
tenancy generated without it: it has no workspace table. Add a migration
`createScimSchemaMigration("<file name>")` from
`@getstrata/bootstrap/auth/accountSchema` and declare `tenant_id: field.number()`
on the users model.

## Test databases

Check `TEST_DATABASE_URL`, `TEST_MIGRATION_DATABASE_URL` and, with RLS,
`TEST_OPERATIONS_DATABASE_URL` in your environment and CI. The generated test
database uses `_strata_<prefix>_<hash>_test`. Verify the actual database and
server behind every role, including poolers, direct endpoints and DNS aliases.
The migration login uses the runtime database name even when its URL names a
maintenance database. PostgreSQL logins and memberships are shared across a
cluster. Use separate roles or clusters when tests must never affect
development credentials. If a name conflicts, configure a new disposable
target and migrate it before testing. Keep existing databases intact.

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

The generated `.env` names the local databases; `.env.example` lists every setting. Frontend and tenancy are chosen in `src/app.ts`, not in the environment. The environment example contains selected integrations only. SAML requires React with cookie authentication and `--saml`; configure its IdP settings.

Use `bun run format` or `bun run format:check` with the generated Bun version. The CLI formats the new project before creating `.env`. Direct template rendering remains deterministic and starts no formatter. `.editorconfig` fixes basic whitespace locally.

### Optional React page navigation

The default starter needs no browser bundle. For an interactive section, serve
your own browser entry built with `bun build resources/js/client.tsx --target=browser`
and load it from your layout under its existing content security policy.
The browser target selects the `browser` export of `@getstrata/core/view/navigation`.
Other bundlers must honor this export condition for client builds. Server imports
still require Bun. Use the same asset version on both sides and change it when deploying new assets.

In a controller, authorize the read and prepare an explicit public projection
before choosing the response. The page name and props retain the types declared
through `withPages`.

```ts
import { createPageResponder } from '@getstrata/core/view/navigation';

const pages = this.views.withPages<{ 'orders/show': { reference: string } }>();
const respond = createPageResponder(pages, 'assets-42');
return respond(request, 'orders/show', { reference: order.reference });
```

A direct visit renders HTML through the existing view engine. A page visit
returns only the supplied JSON props, page name and asset version. Shared
layout resolution is skipped for JSON. Never put authorization in the layout
or pass an entire model, secrets or server-only props. Both responses use
`private, no-store` and vary by page negotiation and fetch site.

In your browser entry, use an existing React root and an explicit page map.
Check application-specific props before rendering.

```tsx
import { createPageNavigation } from '@getstrata/core/view/navigation';

const pages = createPageNavigation(window, 'assets-42', {
	'orders/show'({ reference }) {
		if (typeof reference !== 'string') throw new TypeError('Expected an order reference.');
		root.render(<Order reference={reference} />);
	},
});
```

Keep real links. For an ordinary unmodified click on an opted-in link, call
`event.preventDefault()` and `void pages.visit(event.currentTarget.href)`.
Leave modified clicks, downloads, anchors, external links, forms and sign-in
flows to the browser. The client issues same-origin GET requests and aborts
superseded visits. Back and forward refetch the URL without putting props in
history. Redirects, unknown pages, malformed responses, rendering callback
errors and asset version conflicts (HTTP 409) fall back to a document visit.
Call `pages.dispose()` when unmounting the navigation root.
