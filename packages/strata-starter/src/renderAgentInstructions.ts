import { MINIMUM_POSTGRES_MAJOR } from '@getstrata/core/tenant/enableTenantRls';

import type { StarterFeaturePlan } from './featurePlan.ts';
import { GENERATED_REDIS_MINIMUM } from './renderDocumentation.ts';

/** Consumer instructions follow the selected app, never the framework contributor workspace. */
export function renderAgentInstructions(projectName: string, plan: StarterFeaturePlan): string {
	const { layers, decisions, services } = plan;

	const extras = [
		...Object.entries(layers.extras)
			.filter(([, enabled]) => enabled)
			.map(([name]) => name),
		...(layers.registration ? ['registration'] : []),
		...(layers.passkeys ? ['passkeys'] : []),
		...(decisions.cookie && decisions.token ? ['api-tokens'] : []),
	].sort();

	return `# Building ${projectName}

This is an application built with Strata, TypeScript and Bun. Build product features
in this app using the installed public APIs; do not recreate framework internals or
edit node_modules. Follow Laravel-style organization where it fits TypeScript.

## Start here

Read README.md, package.json and the files involved in the feature. Installed package
versions and current application code take precedence over generic examples. Runtime
choices live in src/config/app.ts, src/config/auth.ts and the environment. strata.layers.json
records generation choices; editing it does not reconfigure the application.
Update this guide when the app's structure or stack changes. Do not print secrets
from .env or commit credentials.

Starting stack: frontend=${layers.frontend}; database=postgres; auth=${layers.auth};
tenancy=${layers.tenancy}; cache=${layers.cache}; queue=${layers.queue}; mail=${layers.mail}.
Selected extras: ${extras.join(', ') || 'none'}.
Servers: PostgreSQL ${MINIMUM_POSTGRES_MAJOR} or newer, and Redis ${GENERATED_REDIS_MINIMUM} or newer whenever REDIS_URL is set;
boot refuses older servers.

## Where features belong

- src/routes/api.ts and src/routes/web.ts: endpoints and their middleware.
- src/http/controllers/: named actions; create a controller when needed.
- src/http/requests/: input validation and request authorization when needed.
- src/policies/: resource access rules when needed.
- src/models/: model classes; add new classes to src/models/register.ts.
- src/db/migrations/: explicit schema changes, separate from model declarations.
- src/db/factories/UserFactory.ts: user test data with explicit credentials and invocation-owned persistence.
- src/db/seed.ts: explicit development-only seed entrypoint.
- src/config/app.ts and src/bootstrap/: configuration and dependency composition.
${decisions.serverViews ? '- resources/js/Pages/ contains the React pages rendered by Bun. Use the existing layout and pass props from a controller.\n' : ''}
Optional folders need not exist until their first feature is added. Larger domains
may use modules; ordinary CRUD needs no module, forwarding service or repository layer.

Generated policies deny access by default. For grouped CRUD with make:module, review the
migration and implement the module policy. The module registers its own model and grants the
plural resource's list, view, create, update and delete abilities in its index.ts, to ${plan.decisions.tenantTable ? 'workspace administrators and owners under abilities.workspace' : 'administrators under abilities.admin'}; change them there.
The view policy without a record controls the whole list. Test allowed and denied requests
with each supported credential and keep token scopes narrow.

## Add a feature

For coordinated CRUD use bun strata make:resource Product --crud. Review the
migration and implement the deny-by-default policy. The generated module registers
the model, policy and routes. Include it explicitly if using a module manifest. Test denied access and conditional writes.

Pass --fields="name:string,price:decimal,shop:belongsTo" to declare columns. The database is the
source of truth: change it in a migration, run bun strata model:sync, then add the lines it prints.

For individual files, use the local CLI from this directory; inspect each command's help before guessing flags:

\`\`\`sh
bun strata make:model Product -mfs
bun strata make:controller ProductController --resource --model=Product
bun strata make:policy ProductPolicy
\`\`\`

1. Declare model fields once with defineModel and field from
   @getstrata/core/database/model. Infer row types with ModelAttributes when needed.
   Put relationships on the model class, for example
   category() { return this.belongsTo(Category, "category_id"); }.
   Register both model classes.
2. Review the generated migration, including columns, indexes and rollback. Model declarations
   do not change the database. Keep applied migrations intact.
3. Extend the generated FormRequest.rules validation and register the same class as
   openApi.body. Keep output fields explicit in the resource. Authorize the operation
   through the application policy. Use kernel.resource with the model to bind records. A fillable list
   is not authorization. Derive identity/ownership values from trusted context.
4. Put application behavior in the controller or a service that adds real domain
   behavior. Register routes through the existing kernel/middleware composition.
5. Use scoped class queries such as Product.where({ name: "Draft" }).get() in business
   controllers. Use DB.transaction(() => Product.create(values)) for related writes.
   In an owned command, use DB.run(database, work) or select database.model(Product) explicitly.
   Import DB from @getstrata/core/database/model. Never cache a session, identity or
   hydrated model across executions.
6. Add focused tests for successful, denied and invalid operations. Check persisted
   outcomes and rollback when a feature changes data.

Use @getstrata/core/... and @getstrata/bootstrap/... public subpaths. Inspect installed
types and neighboring app code before inventing an API. Pass narrow dependencies to
controllers through their constructors; do not pass the whole container. Declare HTTP
actions as readonly arrow fields so callbacks retain their receiver. Include only
used request parameters, with native Request or typed RouteRequest parameters.
Reusable controllers may accept execution ports in an action; never retain them
across requests. Omit constructors when there are no dependencies. Prefer native Bun HTTP, SQL, streaming
and image capabilities through Strata's APIs instead of adding duplicate frameworks.

## Access and the selected stack

Check src/config/auth.ts for installed guards. Public registration follows FEATURE_REGISTRATION. Keep verification and MFA checks on privileged access.
Write and find users by email only through the account services (accounts.emailColumns, emailWhere, emailIdentifier): users.email may be ciphertext, and users.email_lookup is what lookups and uniqueness match.
${decisions.token ? 'Issue named tokens explicitly with the minimum abilities. Never return the stored hash.\n' : ''}${decisions.rls ? 'Define named workspace grants in src/config/auth.ts. Require an active membership on the selected host for workspace actions. Keep the identity-only policy on account routes such as invitation acceptance, which can run before membership is active. Recheck workspace permissions with runWorkspaceAction for jobs and commands. A home tenant or platform role grants no workspace access.\n' : ''}See [Accounts and sign-in](README.md#accounts-and-sign-in) for the routes and credential transitions selected here. To add a supported capability, run bunx create-strata --help and use the matching install command from the project root. Review the diff before applying migrations.

Keep the generated authentication and account-state checks. Authentication, abilities and resource policies are separate checks; do not bypass them in a new endpoint.
${decisions.cookie ? `Preserve the existing cookie/CSRF handshake and server-side session handling. JSON clients refresh the CSRF token after ${decisions.mfa ? 'session sign-in, session logout or browser MFA enrollment' : 'session sign-in or logout'}. Do not store session credentials in browser storage or mint cookies in controllers.\n` : ''}${decisions.token ? 'Preserve bearer credential verification and expiry. Do not persist bearer credentials in localStorage or sessionStorage, or treat unverified claims as identity.\n' : ''}${decisions.rls ? 'PostgreSQL RLS is selected. Preserve tenant_id columns and tenant-aware models. The generated model migration defaults tenant_id to app_current_tenant_id() inside the workspace transaction. Keep tenant_id outside the fillable fields. If a custom schema needs an explicit owner, use Product.create(values, { tenant_id: established.tenant.id }). Keep runtime access on the restricted app role and tenant policy inside the owned transaction; isolated operations and migration credentials never belong in request handlers. A new table forces RLS with a policy; declare narrower runtime access, or none, in src/db/runtimeGrants.ts.\n' : 'No tenancy is selected. Do not invent tenant fields or middleware without adding the corresponding schema and application policy.\n'}${decisions.redisQueue ? 'Redis queued work needs a separate bun run queue:work process. Make job effects idempotent and preserve retry/cancellation semantics.\n' : 'The queue is synchronous; HTTP startup does not create a background queue worker.\n'}Only run bun run outbox:work when this application uses SQL durable listeners.
${layers.mail === 'log' ? 'Mail is logged locally; configure an actual mail transport before relying on delivered account emails.\n' : 'SMTP is selected; use the configured transport and preserve failure/retry handling without logging credentials.\n'}
## Feature work

- Use createProductFactory().make() for in-memory attributes. Call .create() inside
  the test's model scope with trusted fixture values to get a Product instance. For related
  fixtures use .has() or .for(), supplying the child column name for a custom foreign key.
  Call ProductSeeder(selected) in
  an owned seed transaction.${decisions.rls ? ' For business data, use the workspace transaction.' : ''}
  Never seed the live database with example data.
- Use bun strata make:job SendReceipt and dispatch through
  await services.queue.dispatch(new SendReceiptJob(), { id }) in a route factory's
  handler. Design retry-safe work and verify the job payload type.
- For durable work, generate bun strata make:event OrderPlaced and
  bun strata make:listener SendReceipt --event=order.placed --durable. Register
  the listener in src/outbox/registry.ts. In the same transaction as the order,
  await publishOrderPlaced(services.outbox, transaction, { id }). Run the outbox worker.
- Use bun strata make:command and the generated withDatabase helper for commands.${decisions.rls ? ' For tenant data, pass the workspace ID to withWorkspace and use its selected transaction.' : ''}
- Inspect data with bun strata tinker --execute "await User.query().count()"; registered models are in scope.${decisions.rls ? ' Read tenant rows inside withWorkspace(id, ...).' : ''}
- Start a feature test with bun strata make:test ProductTest. Follow tests/http.test.ts
  for request setup and teardown. Check the actual status, payload and stored state.
${decisions.serverViews ? '- Use bun strata make:view products/index, render the page from your controller with this.views.withPages<{ "products/index": { title: string; message: string } }>().render("products/index", { title: "Products", message: "Our catalog" }, { request }), and register the GET in src/routes/web.ts. Pass explicit page props.\n' : ''}
## Commands and validation

Use the Bun version in .bun-version. Follow README.md for environment setup and
${services.docker.length ? `selected Docker services (${services.docker.join(', ')}).` : services.local.length ? `local services (${services.local.join(', ')}).` : 'local startup; this selection needs no supporting service containers.'}

\`\`\`sh
bun install
bun strata env:init
bun run check
bun run format:check
bun run db:migrate:test   # the TEST_* databases in .env, before bun run test
bun run test
bun run db:migrate
bun run dev
\`\`\`

Run migrations against the intended development database after reviewing the changes.
db:fresh and db:fresh:test (the test database) are destructive; never use them on shared or
production data. Demo seeds are
development-only. Use disposable test data. The [testing guide](https://github.com/EyK-26/strata/blob/main/docs/TESTING.md) covers fixtures, isolation and real sign-in.
Use bun run format to apply formatting, then inspect the diff. There is no linter by default:
bun run check typechecks and bun run format:check checks formatting.
Inspect package.json for additional commands and add application tests where needed.

Keep changes small and inspect the diff. Avoid reading unrelated files or repeatedly
running full suites. Recheck affected behavior after edits; report what ran and what
remains unverified. Do not replace a failed check with a weaker assertion. Keep new
dependencies, public APIs and infrastructure proportional to the product requirement.
Use a caret range beginning at the release you tested and commit bun.lock. Keep the @getstrata packages together on one ^ major.

## Framework reference

- [Application workflow](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md)
- [Models and migrations](https://github.com/EyK-26/strata/blob/main/docs/DATABASE.md)
- [Authentication](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md)
- [Tenancy](https://github.com/EyK-26/strata/blob/main/docs/TENANCY.md)
- [Uploads and images](https://github.com/EyK-26/strata/blob/main/docs/MEDIA.md)

Documentation on main may be newer than the installed release. Keep this app's
versions and public type contracts authoritative. Adding a feature should not require
studying Strata's contributor workspace or changing framework package versions.
`;
}
