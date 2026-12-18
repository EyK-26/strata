# Starter

`bunx create-strata my-app` creates an application with the selected layers. Use
arrow keys and Enter in the wizard; Space toggles compatible extras. For automated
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
selected capability. It leaves `.env` and applied migrations alone and refuses
to overwrite a conflicting edit. If a target has local changes, save the diff,
restore its generated version, install, then reapply and review your changes.
Updating package versions alone never rewrites generated files.

## Docker or local services

| Flag                               | Behavior                                        |
| ---------------------------------- | ----------------------------------------------- |
| `--docker`                         | Generate Compose for required services          |
| `--no-docker`                      | Use locally available services; no Compose file |
| `--docker-services=postgres,redis` | Generate only the selected compatible services  |

A listed service that no selected option uses (for example `mailpit` with `--mail=log`,
or `adminer` without `postgres`) is left out with a warning.

`--yes` does not imply Docker. Add `adminer` explicitly to `--docker-services` for
a PostgreSQL UI; the interactive wizard also offers it. Start the debug
profile with `docker compose --profile debug up -d --wait`. Adminer binds to
`127.0.0.1:8080`. The generated README contains the selected service names and
local credentials. They are for development, not production.

PostgreSQL applications use a restricted runtime role. Migrations/provisioning use
separate administrative credentials. See [PostgreSQL provisioning](POSTGRES-PROVISIONING.md)
and [production configuration](PRODUCTION.md).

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

## Schema upgrades

A newly generated app includes every versioned starter migration and applies it to its
new, empty tables. On an existing database each one upgrades what the app's earlier
migrations created.

- `0009_failed_job_storage`: the failed-job delivery key and `failed_at` index. See
  [queues](QUEUES.md#failed-job-identity-and-replay).
- `0010_widen_audit_identifiers`: 64-bit audit identifiers. See
  [audit](AUDIT.md#identifier-width-upgrade) for the table lock it takes.
- `0011_index_outbox_retention`: the outbox retention index.
- `0012_upgrade_credential_integrity` (apps with user accounts): the credential schema
  of the current `0001`. It deletes sessions, one-time tokens and API tokens whose user
  no longer exists, then adds foreign keys from those credentials to `users`. With a
  workspace table it adds the `users.tenant_id` foreign key and removes its `DEFAULT 1`;
  without RLS it first creates the `default` workspace, as a new app does. With RLS it
  adds `owner_tenant_id` to sessions and one-time tokens, fills it from each user's home
  workspace and adds its foreign key, trigger, index and the indexed tenant policy; with
  billing it forces RLS on `subscription`. It stops with an error, changing nothing,
  when a user's `tenant_id` names a workspace that no longer exists: create that
  workspace or move the user, then migrate again. The upgrade rewrites and locks the
  credential tables while it runs; schedule it like other blocking schema changes.
  Rolling it back keeps the new constraints.
- `0013_user_email_lookup` (apps with user accounts): adds `users.email_lookup`, which
  account lookups, email uniqueness and the RLS identifier match, and fills it with each
  plaintext address; adds `users.updated_at` (SCIM `meta.lastModified`), starting at
  `created_at`, with the trigger that maintains it. It stops with an error, changing
  nothing, when two addresses differ only in case or surrounding spaces, or a row holds
  ciphertext without a lookup. See [field encryption](ENCRYPTION-ROTATION.md#email-encryption-in-generated-apps).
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
