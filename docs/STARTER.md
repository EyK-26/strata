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
need a separate `OPERATIONS_DATABASE_URL`. On an empty development or test
database, `bun strata migrate` or `bun strata migrate --test` creates workspace

1. When deploying to production, create an approved workspace explicitly with
   `bun strata workspace:create <slug>` and configure its host mapping. See
   [tenancy](TENANCY.md) and [test database setup](TESTING.md).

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
guard assembly, encryption codecs and account HTTP handlers. Keep application
permissions, route declarations and page layout in the app. See
[customizing account routes](AUTH.md#customize-account-routes).
The CLI rejects `--no-mfa` and `--no-email-verification` because either would
prevent an initial administrator from completing setup.

## Add capabilities to a generated app

Run the command you need from the project directory. Start with a clean working
tree and use the generator for your recorded installer baseline. If you have
already upgraded the framework dependencies to a new major, follow
[the adoption procedure below](#maintaining-a-generated-application) first.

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
bun strata make:model Product -m
bun strata make:controller ProductController
bun strata make:request StoreProductRequest
bun strata make:policy ProductPolicy
```

The `-m` option writes the create migration. Omit it if you already have
one, including a migration from `make:migration create_products`.
Declare model fields once, register the class, review the migration and connect
controller actions with explicit validation and authorization. Construct each
controller once with its stable services; its readonly arrow-field actions receive the
request and any required ports, and validate bodies with a `FormRequest`. Omit unused
request parameters and empty constructors. Ordinary CRUD uses
the model directly. Larger features can use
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
- Apply new schema migrations using the [upgrade procedure](UPGRADING.md).
- Run Redis jobs with `queue:work` and SQL durable listeners with `outbox:work` in
  separate processes using the same application configuration. HTTP startup does not
  start these workers. See [queues](QUEUES.md) and [scheduling](SCHEDULER.md).
- `/health` and `/ready` check dependencies and the migration inventory.
  `/live` reports HTTP liveness before migrations.

Keep authentication, resource permissions and tenant filters explicit. See [auth](AUTH.md) and
[tenancy](TENANCY.md).

## Maintaining a generated application

Update the CLI, bootstrap and core together. Check the resolved versions in
`bun.lock` and commit it with `package.json`. Installers accept stable exact,
caret and tilde requirements in the major of the app's installer baseline.

A maintained app that has upgraded its dependencies can adopt the target
starter for future capability installs. Pin `target_release` to the exact
generator release and run these commands from the app root.

```sh
bunx create-strata@"$target_release" upgrade:plan
bunx create-strata@"$target_release" upgrade:diff
```

Run the reference generation command from the plan. Review the differences and
merge needed changes by hand. Adoption checks the generated files that currently
available capability installers would change. Those files must match the target
reference and belong to the recorded inventory. The `package.json` check only
requires compatible dependencies. Paths the installers would create must be free.
For example, the 12.0.1 React starter with RLS moving to 14.0.0 required
reconciling both `README.md` and `AGENTS.md` with the target reference.
Save your edits and reapply them after installation. Review the new field
helper in `resources/js/Layouts/App.tsx` and the password hints in
`Register.tsx` and `ResetPassword.tsx` together. The installer cannot
update these application views on your behalf.
Review dependency additions and keep historical migrations as recorded.

```sh
bunx create-strata@"$target_release" upgrade:adopt --apply
bunx create-strata@"$target_release" install:api
```

Adoption records `adoptedStarter` alongside the original `starter` in
`.strata/generator.json`. It writes only the inventory and retains its file list.
Review and commit the inventory. See the [upgrade guide](UPGRADING.md) for
qualifying migrations and moving prototypes generated before 10.0.0.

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

Generated configuration keeps local database defaults in `src/config/app.ts`; database commands reuse that configuration. Tenancy is selected there rather than through `TENANCY_DRIVER` in `.env`. The environment example contains selected integrations only. SAML requires React with cookie authentication and `--saml`; configure its IdP settings and then enable `FEATURE_SAML=true`.

Use `bun run format` or `bun run format:check` with the generated Bun version. The CLI formats the new project before creating `.env`. Capability installers format temporary copies of the templates to check for local edits. They never run the formatter on your working tree. Direct template rendering remains deterministic and starts no formatter. `.editorconfig` fixes basic whitespace locally. `strata.layers.json` records generation choices and `.strata/generator.json` records the inventory version, CLI formatter and generated paths.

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
