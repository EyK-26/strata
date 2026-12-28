import { authLabel, type Decisions, selectedExtras } from './decisions.ts';

/** Consumer instructions follow the selected app, never the framework contributor workspace. */
export function renderAgentInstructions(projectName: string, decisions: Decisions): string {
	const extras = selectedExtras(decisions).sort();

	return `# Building ${projectName}

This is an application built with Strata, TypeScript and Bun. Build product features
in this app using the installed public APIs; do not recreate framework internals or
edit node_modules. Follow Laravel-style organization where it fits TypeScript.

## Start here

Read README.md, package.json and the files involved in the feature. Installed package
versions and current application code take precedence over generic examples. Runtime
choices live in src/app.ts, src/config/auth.ts and the environment.
Update this guide when the app's structure or stack changes. Do not print secrets
from .env or commit credentials.

Starting stack: frontend=${decisions.react ? 'react' : 'api'}; database=postgres; auth=${authLabel(decisions)};
workspaces=${decisions.workspaces ? 'yes' : 'no'}; cache=${decisions.redisCache ? 'redis' : 'array'}; queue=${decisions.redisQueue ? 'redis' : 'sync'}; mail=${decisions.smtp ? 'smtp' : 'log'}.
Selected extras: ${extras.join(', ') || 'none'}.

## Where features belong

- ${decisions.react ? 'src/routes/api.ts and src/routes/web.ts' : 'src/routes/api.ts'}: endpoints and their middleware.
- src/http/controllers/: named actions; create a controller when needed.
- src/http/requests/: input validation and request authorization when needed.
- src/policies/: resource access rules when needed.
- src/models/: model classes, registered at boot, as are src/policies, src/jobs, src/listeners,
  src/observers, src/commands and src/providers.
- src/db/migrations/: explicit schema changes, separate from model declarations.
- src/db/seed.ts: development data; accounts.create adds an account once per email.
- src/lang/: translations, one file per language (\`bun strata make:language de\`); the English text is the key, for t()${decisions.react ? ' and, in pages, useLanguage()' : ''}.
- src/app.ts: the application definition; src/config/auth.ts: accounts and sign-in.
${decisions.react ? '- resources/js/pages/ contains the React pages rendered by Bun, and resources/js/layout.tsx surrounds them. A route returns view(Page, data); the page gets exactly that data. Write forms with useForm and Form from @getstrata/framework/react.\n' : ''}
Optional folders need not exist until their first feature is added. Larger domains
may use modules; ordinary CRUD needs no module, forwarding service or repository layer.

Generated policies allow ${decisions.workspaces ? 'the owners and admins of the current workspace' : 'administrators'} and refuse everyone else: one
line per action, which you change to decide who else may act.
The view policy without a record controls the whole list. Test allowed and denied requests
with each supported credential and keep token scopes narrow.

## Add a feature

For a new resource run one command; it writes no module:

\`\`\`sh
bun strata make:resource Product --crud --fields="name:string,price:decimal"
\`\`\`

It writes the model, its migration, the requests, the policy, the presenter, the controller, a
factory, a seeder, a feature test and the routes. The model and policy are registered because of
where they are. Review the migration and the policy, and test denied access and conditional writes.
If src/models/Product.ts exists, \`make:resource Product --crud\` reads it and its table and
writes no model and no migration; a request may set the columns in \`static $fillable\`. For a
table without a model, run \`make:model Product --from-table products\` first. The response shows
every column except those in \`$hidden\`: hide a column first, or review the presenter.

The database is the source of truth for columns: change it in a migration, run
\`bun strata model:sync\`, then expose each new column where it belongs.

For single files, inspect each command's help before guessing flags:

\`\`\`sh
bun strata make:model Category -mfs
bun strata make:policy ReportPolicy
\`\`\`

1. Declare model fields once with defineModel and field from
   @getstrata/framework/model. Infer row types with ModelAttributes when needed.
   Put relationships on the model class, for example
   category() { return this.belongsTo(Category, "category_id"); }.
2. Review the generated migration, including columns, indexes and rollback. Model declarations
   do not change the database. Keep applied migrations intact.
3. Extend the generated FormRequest.rules validation and keep output fields explicit in the
   resource. Declare routes with defineRoutes: resource(path, Controller, { model, input, output })
   binds records and checks the policy. A fillable list is not authorization. Derive
   identity/ownership values from trusted context.
4. Put application behavior in the controller or a service that adds real domain
   behavior. Declare access rules on the route or its group.
5. Use scoped class queries such as Product.where({ name: "Draft" }).get() in business
   controllers. Use DB.transaction(() => Product.create(values)) for related writes.
   In an owned command, use DB.run(database, work) or select database.model(Product) explicitly.
   Import DB from @getstrata/framework/database. Never cache a session, identity or
   hydrated model across executions.
6. Add focused tests for successful, denied and invalid operations. Check persisted
   outcomes and rollback when a feature changes data.

Import the framework from @getstrata/framework/<area>, such as model, routes or validation. Inspect installed
types and neighboring app code before inventing an API. A controller is constructed once from
the application's services; each action receives the request context. Never retain the
context across requests. Prefer native Bun HTTP, SQL, streaming
and image capabilities through Strata's APIs instead of adding duplicate frameworks.

## Access and the selected stack

src/config/auth.ts selects the guards and account capabilities, including public registration; the framework serves their routes and controllers. Keep verification and MFA checks on privileged access.
Write and find users by email only through the account services (accounts.emailColumns, emailWhere, emailIdentifier): users.email may be ciphertext, and users.email_lookup is what lookups and uniqueness match.
${decisions.token ? 'Issue named tokens explicitly with the minimum abilities. Never return the stored hash.\n' : ''}${decisions.workspaces ? 'Define named workspace grants in src/config/auth.ts. Require an active membership on the selected host for workspace actions: auth: "required" does; auth: "account" admits any signed-in account, with a role only if it is a member, and a route without auth serves non-members as guests. Keep the identity-only policy on account routes such as invitation acceptance, which can run before membership is active. A platform role grants no workspace access.\n' : ''}See [Accounts and sign-in](README.md#accounts-and-sign-in) for the routes and credential transitions selected here. To add a supported capability, run bun strata install <name> from the project root.

Keep the generated authentication and account-state checks. Authentication, abilities and resource policies are separate checks; do not bypass them in a new endpoint.
${decisions.cookie ? `Preserve the existing cookie/CSRF handshake and server-side session handling. JSON clients refresh the CSRF token after session sign-in, session logout or browser MFA enrollment. Do not store session credentials in browser storage or mint cookies in controllers.\n` : ''}${decisions.token ? 'Preserve bearer credential verification and expiry. Do not persist bearer credentials in localStorage or sessionStorage, or treat unverified claims as identity.\n' : ''}${decisions.workspaces ? 'The application has workspaces, kept apart by PostgreSQL row-level security. Preserve workspace_id columns and workspace-aware models. The generated model migration defaults workspace_id to app_current_workspace_id() inside the workspace transaction. Keep workspace_id outside the fillable fields. If a custom schema needs an explicit owner, use Product.create(values, { workspace_id: established.workspace.id }). Keep runtime access on the restricted app role and workspace policy inside the owned transaction; isolated operations and migration credentials never belong in request handlers. A new table forces RLS with a policy; declare narrower runtime access, or none, in src/db/runtimeGrants.ts.\n' : 'There are no workspaces. Do not invent workspace fields or middleware without adding the corresponding schema and application policy.\n'}${decisions.redisQueue ? 'Redis queued work needs a separate bun run queue:work process. Make job effects idempotent and preserve retry/cancellation semantics.\n' : 'The queue is synchronous; HTTP startup does not create a background queue worker.\n'}Only run bun run outbox:work when this application uses SQL durable listeners.
${!decisions.smtp ? 'Mail is logged locally; configure an actual mail transport before relying on delivered account emails.\n' : 'SMTP is selected; use the configured transport and preserve failure/retry handling without logging credentials.\n'}
## Feature work

- Use createProductFactory().make() for in-memory attributes. Call .create() inside
  the test's model scope with trusted fixture values to get a Product instance. For related
  fixtures use .has() or .for(), supplying the child column name for a custom foreign key.
  Call a seeder from src/db/seed.ts with its context, or run it alone with
  bun strata db:seed ProductSeeder; both run in one transaction.${decisions.workspaces ? ' For business data, use the workspace transaction.' : ''}
  Never seed the live database with example data.
- Use \`bun strata make:job SendReceipt\` and dispatch through
  await services.queue.dispatch(new SendReceiptJob(), { id }) with the services your
  controller was constructed with. Design retry-safe work and verify the job payload type.
- For durable work, generate \`bun strata make:event OrderPlaced\` and
  \`bun strata make:listener SendReceipt --event=order.placed --durable\` and write its
  effect. In the same transaction as the order,
  await publishOrderPlaced(services.outbox, transaction, { id }). Run the outbox worker.
- Use \`bun strata make:command RefreshCatalog\` and the generated withDatabase helper for commands.${decisions.workspaces ? ' For workspace data, pass the workspace ID to withWorkspace and use its selected transaction.' : ''}
- Inspect data with bun strata tinker --execute "await User.query().count()"; registered models are in scope.${decisions.workspaces ? ' Read workspace rows inside withWorkspace(id, ...).' : ''}
- Start a feature test with \`bun strata make:test ProductTest\`. useApplication() boots the
  application over its own copy of the test database, reset before every test. Check the status,
  payload and stored state; [Test](README.md#test) in README.md has an example.

${decisions.react ? '- Use `bun strata make:resource Supplier --crud --web` for pages with create, edit and delete forms. For one page use `bun strata make:view products/summary`, import it in src/routes/web.ts, return view(Summary, { title: "Products" }) from the handler and declare the GET there.\n' : ''}
## Commands and validation

Use the Bun version in .bun-version. README.md has the setup commands and the Docker Compose
services (${decisions.services.join(', ')}). Check a change with \`bun run check\`,
\`bun run format:check\` and, after \`bun run db:migrate:test\`, \`bun run test\`.

Run migrations against the intended development database after reviewing the changes.
db:fresh and db:fresh:test (the test database) are destructive; never use them on shared or
production data. Demo seeds are
development-only. Use disposable test data. The [testing guide](https://github.com/EyK-26/strata/blob/main/docs/testing.md) covers users, assertions, fakes and isolation.
Use bun run format to apply formatting, then inspect the diff. There is no linter by default:
bun run check typechecks and bun run format:check checks formatting.
Inspect package.json for additional commands and add application tests where needed.

Keep changes small and inspect the diff. Avoid reading unrelated files or repeatedly
running full suites. Recheck affected behavior after edits; report what ran and what
remains unverified. Do not replace a failed check with a weaker assertion. Keep new
dependencies, public APIs and infrastructure proportional to the product requirement.
Pin @getstrata/framework to one exact version and commit bun.lock.

## Framework reference

- [The application](https://github.com/EyK-26/strata/blob/main/docs/application.md) and [routing](https://github.com/EyK-26/strata/blob/main/docs/routing.md)
- [Models](https://github.com/EyK-26/strata/blob/main/docs/models.md) and [migrations](https://github.com/EyK-26/strata/blob/main/docs/migrations.md)
- [Sign-in](https://github.com/EyK-26/strata/blob/main/docs/auth.md) and [authorization](https://github.com/EyK-26/strata/blob/main/docs/authorization.md)
- [Workspaces](https://github.com/EyK-26/strata/blob/main/docs/workspaces.md)${decisions.workspaces ? ' and [members and access](https://github.com/EyK-26/strata/blob/main/docs/workspace-members.md)' : ''}
- [Files and images](https://github.com/EyK-26/strata/blob/main/docs/storage.md)

Documentation on main may be newer than the installed release. Keep this app's
versions and public type contracts authoritative. Adding a feature should not require
studying Strata's contributor workspace or changing framework package versions.
`;
}
