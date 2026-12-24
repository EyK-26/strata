import { MINIMUM_POSTGRES_MAJOR } from '@getstrata/core/tenant/enableTenantRls';

import { SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import {
	appDatabaseName,
	GENERATED_POSTGRES_APP_ROLE,
	usesComposePostgres,
} from './databaseDefaults.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { dockerImageName, renderDockerCompose } from './renderDocker.ts';
import { renderSupportingToolsReadme } from './renderSupportingTools.ts';
import { STARTER_VERSION } from './version.ts';

/** The oldest Redis a Strata app boots against (`MINIMUM_REDIS_VERSION` in the bootstrap). */
const GENERATED_REDIS_MINIMUM = '8.12';

function accountSetup(plan: StarterFeaturePlan): string {
	const { cookie, emailVerification, mfa } = plan.decisions;

	const csrf = cookie
		? `For anonymous and cookie-authenticated JSON writes, including login, fetch \`GET /api/v1/auth/csrf\` first. Keep its cookie and send the JSON \`token\` as \`X-CSRF-Token\`. Refresh the token after ${mfa ? 'a successful session sign-in, session logout or browser MFA enrollment' : 'a successful session sign-in or logout'} because the CSRF cookie rotates. Send the calling page’s \`Origin\`. By default it must match the request URL’s origin (scheme, host and port) as seen by the server. Production also accepts the origin of \`APP_URL\` behind a TLS-terminating proxy. An explicit \`CSRF_TARGET_ORIGIN\` requires that single origin and a matching \`Host\`. For a local CLI client, include \`Origin: http://localhost:3000\` when using that origin.`
		: 'Bearer-only apps accept anonymous account requests and bearer-authenticated writes without CSRF cookies or an Origin header.';

	return `${csrf}

\`MAIL_DRIVER=log\` redacts signed links. To test ${emailVerification ? 'verification and password reset' : 'password reset'} locally, start Mailpit and set these values in \`.env\` for an app running on the same host. Restart the app, request a fresh link and open the Mailpit inbox at http://localhost:8025.

\`\`\`dotenv
MAIL_DRIVER=smtp
MAIL_HOST=127.0.0.1
MAIL_PORT=1025
MAIL_FROM=noreply@example.test
MAIL_SECURE=false
MAIL_ALLOW_INSECURE_LOCAL=true
\`\`\`

Use these plaintext settings only for local loopback delivery.`;
}

/**
 * Written per layer so it can only list routes this app actually serves.
 * A static template drifts the moment the auth stack changes.
 */
function renderApiDocs(projectName: string, plan: StarterFeaturePlan): string {
	const layers = plan.layers;

	const tokenPath = plan.decisions.tokenLoginPath;

	const rows = ['| Method | Path | Notes |', '| --- | --- | --- |'];

	rows.push(
		'| `GET` | `/live` | Plain text `ok` while the HTTP process responds. |',
		'| `GET` | `/health` | Plain text readiness result, `ok` (200) or `degraded` (503). |',
		'| `GET` | `/ready` | JSON readiness result. It checks dependency access and the complete migration inventory and returns 503 when unavailable. |',
	);

	if (plan.decisions.token) {
		rows.push(
			`| \`POST\` | \`${tokenPath}\` | \`{ email, password, token_name?, abilities?, expires_in_days?, mfa_code? }\` returns \`{ token, expires_at }\`.${plan.decisions.cookie ? ' Requires cookie CSRF protection.' : ''} |`,
			plan.decisions.cookie
				? '| `GET` | `/api/v1/auth/me` | Current user from the session or bearer token. |'
				: '| `GET` | `/api/v1/auth/me` | Requires `Authorization: Bearer <token>`. |',
		);
	}

	rows.push(
		'| `POST` | `/api/v1/auth/register` | When `FEATURE_REGISTRATION=true`, returns neutral `{ ok: true }` (201). Sign in separately. |',
		'| `POST` | `/api/v1/auth/forgot-password` | Accepts a reset request and returns neutral `{ ok: true }`. Eligible accounts are mailed a signed link in the background. |',
		'| `POST` | `/api/v1/auth/reset-password` | Consumes the signed link. |',
		...(plan.decisions.bearerApi
			? ['| `GET` | `/api/user` | Current user for the active guard. |']
			: []),
		...(plan.decisions.cookie
			? ['| `GET` | `/api/v1/auth/csrf` | Issues the current browser CSRF token. |']
			: []),
		`| \`POST\` | \`/api/v1/auth/logout\` | ${plan.decisions.cookie ? 'Ends the browser session and rotates CSRF.' : 'Revokes the submitted opaque token.'}${plan.decisions.cookie && plan.decisions.token ? ' With an opaque token, revokes that token instead.' : ''} |`,
		'| `PATCH` | `/api/v1/auth/email` | Submit `{ current_password, email }` to change your email and revoke credentials. |',
		'| `PATCH` | `/api/v1/auth/password` | Submit `{ current_password, password }` to update your password and revoke credentials. |',
		...(plan.decisions.rls
			? [
					'| `GET` | `/api/v1/workspace/invitations` | List the pending invitations, with `workspace:manage`. |',
					'| `POST` | `/api/v1/workspace/memberships` | Invite an account by email, or change, suspend, resume or remove a member, with `workspace:manage`. |',
					'| `POST` | `/api/v1/auth/workspace-invitation` | Accept your invitation to the selected workspace after verifying your email. |',
				]
			: []),
	);

	if (plan.decisions.cookie) {
		rows.push(
			`| \`POST\` | \`/api/v1/auth/login\` | \`{ email, password${plan.decisions.mfa ? ', mfa_code?' : ''} }\` sets the session cookie and returns \`{ ok: true }\`. Requires CSRF and rotates it on success.${plan.decisions.mfa ? ' Supply a current code or one-use recovery code for an enrolled account.' : ''} |`,
		);

		if (!plan.decisions.token) {
			rows.push('| `GET` | `/api/v1/auth/me` | Current user from the session cookie. |');
		}
	}

	if (plan.decisions.emailVerification) {
		rows.push('| `POST` | `/api/v1/auth/verify-email` | Consumes the signed verification token. |');
	}

	rows.push(
		`| \`POST\` | \`/api/v1/auth/credentials\` | ${plan.decisions.cookie ? 'Use the browser session with CSRF and supply `{ password }` or a recent session-bound confirmation.' : 'Use the current opaque token and supply `{ password }`.'} Include a returned handle as \`revoke\` to revoke it. |`,
	);

	if (
		plan.decisions.cookieVerification ||
		(plan.decisions.token && plan.decisions.emailVerification)
	) {
		rows.push(
			'| `POST` | `/api/v1/auth/verification-notification` | Resend a verification message for the authenticated account. A 503 means delivery is unavailable. Try again later. |',
		);
	}

	if (plan.decisions.mfa) {
		rows.push(
			`| \`POST\` | \`/api/v1/auth/confirm-password\` | ${plan.decisions.cookie ? 'Confirm the password in the verified browser session. Send CSRF and retain the confirmation cookie.' : 'Confirm the password with the current token. Returns `{ confirmation, expiresAt }`; send the value as `X-Password-Confirmation`.'} |`,
		);
	}

	if (plan.decisions.mfa) {
		rows.push(
			`| \`GET\` | \`/api/v1/auth/mfa\` | Use a verified ${plan.decisions.cookie ? 'browser session' : 'bearer account'}. Requires the ${plan.decisions.cookie ? 'confirmation cookie' : '`X-Password-Confirmation` header'} (423 without it). Returns \`{ secret, otpauth, setupToken }\` for a new enrollment, or the enrolled status and remaining recovery-code count.${plan.decisions.cookie ? ' Return the setup cookie to keep the same secret.' : ''} |`,
			`| \`POST\` | \`/api/v1/auth/mfa\` | ${plan.decisions.cookie ? 'Submit `{ code, setupToken }` with the same confirmed session and CSRF. Keep the replacement session and fetch a fresh CSRF token.' : 'Submit `{ code, setupToken }` with the current token and `X-Password-Confirmation`. Keep the replacement identity-only token.'} Save the returned recovery codes. Enrollment revokes prior credentials. |`,
			`| \`POST\` | \`/api/v1/auth/mfa/management\` | Submit \`{ action, code${plan.decisions.cookie ? '' : ', password'} }\` with \`action\` set to \`regenerate\` or \`disable\`.${plan.decisions.cookie ? ' Use the confirmed session and CSRF.' : ''} Both actions revoke current credentials without issuing a replacement. Regeneration returns new recovery codes once. |`,
		);
	}

	if (layers.extras.metrics) {
		rows.push(
			'| `GET` | `/metrics` | Prometheus text. Requires `Authorization: Bearer <METRICS_TOKEN>` in every environment; the generated `.env` sets the token. |',
		);
	}

	if (layers.extras.billing) {
		rows.push(
			"| `POST` | `/billing/webhooks/stripe` | Declares `csrf: 'exempt'` and verifies the Stripe signature before it resolves the linked workspace and applies subscription events once. Map Stripe prices to plans in `src/billing/applyStripeWebhook.ts`. |",
			'| `GET` | `/api/v1/billing/subscription` | Current tenant (or first) subscription row. |',
		);
	}

	if (layers.extras.webhooks) {
		rows.push(
			'| `GET`, `POST` | `/api/v1/webhooks` | List and create subscriptions. Creation returns the signing secret once. |',
			'| `DELETE` | `/api/v1/webhooks/:id` | Remove a subscription and its signing secret. |',
			'| `POST` | `/api/v1/webhooks/:id/test` | Queue a test delivery. |',
			'| `GET` | `/api/v1/webhooks/:id/deliveries` | Read recent delivery outcomes. |',
		);
	}

	if (plan.decisions.scim) {
		rows.push(
			'| `GET` | `/scim/v2/ServiceProviderConfig` | SCIM provider capabilities. |',
			'| `GET` | `/scim/v2/Schemas`, `/scim/v2/Schemas/:id` | List or read advertised schemas. |',
			'| `GET` | `/scim/v2/ResourceTypes`, `/scim/v2/ResourceTypes/:id` | List or read supported resource types. |',
			'| `GET`, `POST` | `/scim/v2/Users` | List or create accounts in the credential’s workspace. |',
			'| `GET`, `PUT`, `PATCH`, `DELETE` | `/scim/v2/Users/:id` | Read, update or remove an account. |',
		);
	}

	if (plan.decisions.github) {
		rows.push(
			'| `GET` | `/auth/github` | Redirects to GitHub. 404 unless `FEATURE_OAUTH=true`. |',
			'| `GET` | `/auth/github/callback` | Exchanges the code, JIT user, MFA gate, cookie session. |',
		);
	}

	if (plan.decisions.oidc) {
		rows.push(
			'| `GET` | `/auth/oidc` | OIDC `createAuthorization()` plus `oidc_pkce` cookie. 404 unless `FEATURE_OAUTH=true`. |',
			'| `GET` | `/auth/oidc/callback` | Reads PKCE, exchanges the code, JIT user, MFA gate, cookie session. |',
		);
	}

	if (plan.decisions.saml) {
		rows.push(
			'| `GET` | `/auth/saml` | Start sign-in on the workspace host. Use this URL for the provider tile. |',
			'| `GET` | `/auth/saml/metadata` | Download the service provider metadata for this workspace. |',
			'| `POST` | `/auth/saml/acs` | Complete a browser-initiated sign-in with the signed SAML response and matching RelayState. |',
		);
	}

	const authNote = plan.decisions.token
		? `Sign in with \`POST ${tokenPath}\`${plan.decisions.cookie ? ' after fetching the CSRF token' : ''}. Send \`Authorization: Bearer <token>\` on token requests. Tokens are stored hashed in \`api_tokens\`. The response includes \`expires_at\` and \`expires_in_days\` can request a shorter lifetime than \`API_TOKEN_DEFAULT_EXPIRY_DAYS\` (30 in \`.env.example\`).`
		: `Fetch \`GET /api/v1/auth/csrf\`, then call \`POST /api/v1/auth/login\` with the CSRF cookie and token. A successful response sets the session cookie, rotates the CSRF cookie and returns \`{ ok: true }\`. Fetch a fresh token before your next JSON write.`;

	return `# ${projectName} API

\`FRONTEND_MODE=${layers.frontend}\`. ${
		plan.decisions.apiDocs
			? 'This API serves JSON. The root path is available for your application.'
			: 'Bun serves React pages alongside the API.'
	}

## Routes this app serves today

${rows.join('\n')}

Add application resources with the CLI commands below. The starter contains only the models required by your selected features.

## Auth

${authNote}

${accountSetup(plan)}


## Adding a route

For a complete CRUD API, run \`bun strata make:resource Product --crud\`. The generated module registers the model, policy and routes at boot and grants members its token abilities (\`products:list\`, \`:view\`, \`:create\`, \`:update\`, \`:delete\`). Include it explicitly if you use a module manifest. Review the migration and implement the policy before enabling access. Include the latest detail response's \`ETag\` as \`If-Match\` when updating or deleting a record.

Declare the columns with \`--fields="name:string,price:decimal,shop:belongsTo"\`. After a migration changes a table, \`bun strata model:check\` reports what differs and \`bun strata model:sync Product\` rewrites the model's fields and prints the lines that expose each new column.

For individual files, use the commands below. Put HTTP actions in \`src/http/controllers/\` and register their paths and middleware in \`src/routes/api.ts\` or \`src/routes/web.ts\`. The bootstrap loads these route files once. Controllers inject stable dependencies through their constructors and expose actions through the resource controller adapter. Actions receive Bun's native \`Request\` and typed execution ports only when needed.

\`\`\`sh
bun strata make:model Product -mfs
bun strata make:controller ProductController --resource --model=Product
bun strata make:policy ProductPolicy
bun strata make:test ProductTest
\`\`\`

Review the model, fillable fields and migration. Register Product in \`src/models/register.ts\`, add your policy and run \`bun run db:migrate\`. The resource controller includes request rules and a response projection. Register it with \`context.kernel.resource\`, passing its model and policy. Register the same request classes as OpenAPI bodies. The [generator guide](https://github.com/EyK-26/strata/blob/main/docs/GENERATORS.md) covers the bindings, authorization and conditional writes.

Optional modules in \`src/modules/\` remain available for feature composition. They use the same kernel and execution ports.

## Docs

- [Building apps](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md)
- [Auth choices](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md)
- [Databases](https://github.com/EyK-26/strata/blob/main/docs/DATABASE.md)
`;
}

function renderIntegrationsReadme(plan: StarterFeaturePlan): string {
	const layers = plan.layers;

	const enabled = [
		layers.extras.oauthGithub ? 'GitHub OAuth cookie login (`/auth/github`)' : null,
		layers.extras.oidc ? 'OIDC cookie login (`/auth/oidc`, PKCE in `oidc_pkce`)' : null,
		plan.decisions.saml ? 'SAML cookie login (`/auth/saml`, HTTPS outside loopback)' : null,
		layers.extras.billing
			? 'Stripe subscription sync (`POST /billing/webhooks/stripe`, `GET /api/v1/billing/subscription`)'
			: null,
		layers.extras.webhooks ? 'Outbound webhook management and durable delivery' : null,
	].filter((row): row is string => row !== null);

	const lines = [
		'## Integrations',
		'',
		'Only selected integrations appear in `.env.example`. Add `--saml`, `--oidc`, `--oauth-github`, `--billing` or `--webhooks` when generating the corresponding feature. Framework map: [INTEGRATIONS.md](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md).',
		'',
		'Wizard flags (any stack unless noted): `--oauth-github`, `--oidc` and `--saml` (React with cookie auth), `--billing`, `--webhooks`. They emit controllers, routes, migrations, jobs, or listeners. Startup discovers the application’s declared listeners and jobs.',
		'',
	];

	if (enabled.length > 0) {
		lines.push('Enabled in this app:', '', ...enabled.map((row) => `- ${row}`), '');
	} else {
		lines.push(
			'Run `bunx create-strata --help` for available install commands. For features without an installer, generate a separate app with the same create-strata major and review its changes before adapting them to this project.',
			'',
		);
	}

	if (layers.extras.billing) {
		lines.push(
			'The billing controller verifies the Stripe signature before it resolves the linked workspace. Configure the customer mapping and review `src/billing/applyStripeWebhook.ts` before accepting events. The starter provides subscription synchronization. Your application supplies the admin and storefront pages.',
			'',
		);
	}

	if (layers.extras.webhooks) {
		lines.push(
			'Create and test subscriptions with `/api/v1/webhooks`. Workspace management requires `workspace:manage` under RLS, or administrator access in a single-workspace app. Store the signing secret securely when the create response returns it. The sender uses the configured `KMS_ENCRYPTION_KEYRING` for secrets at rest.',
			'Publish `webhook.publish` with `{ event, data }` inside your business transaction for durable application events. `src/outbox/registry.ts` registers its listener. Use an explicit public payload. Start `bun run outbox:work` to deliver published events.',

			'Each delivery is signed in one header (`WEBHOOK_SIGNATURE_HEADER`, default `x-<APP_KEY_PREFIX>-signature`): `t=<unix seconds>,id=<delivery id>,v1=<signature>`, where `v1` is the hex HMAC-SHA256 of `<t>.<id>.<raw body>` with the subscription secret. The id stays the same across retries. Receivers check it with `verifyWebhookSignature(rawBody, header, secret)` from `@getstrata/core/security/webhookSignature` (five-minute tolerance by default) and drop ids they have already processed.',
			'',
		);
	}

	return `${lines.join('\n')}\n`;
}

function renderOpenApiReadme(): string {
	return `## OpenAPI

Generate and commit the API contract as part of a route change.

\`\`\`bash
bun strata openapi:generate
bun run format:check
bun strata openapi:check
\`\`\`

Run \`openapi:check\` in CI with the app's normal feature settings. The commands compile the route declarations without a running PostgreSQL or Redis instance. Keep route factories free of queries and other I/O so they can be inspected with the same configuration. The document uses a relative server URL and includes the API prefix in each applicable path. The CLI reports operation and path counts. Declared HEAD operations are included.

Add \`--sdk\` to both commands to generate and check \`sdk/typescript/client.ts\`. \`createClient({ baseUrl, token })\` groups operations by resource, such as \`api.tasks.list()\`, \`api.tasks.show(id)\` and \`api.auth.login(body)\`. Each returns a typed result to narrow on \`ok\` and \`status\`; a non-2xx response does not throw. Set \`csrf: true\`, without a \`token\`, for a browser app with cookie sessions. \`api.request(path, init)\` returns a plain fetch \`Response\`.

Add \`openApi: { summary, tags, body: StoreRequest, resource: toResource, status: 201 }\` to the options for \`kernel.route\`. Use the same \`FormRequest\` class in the controller to validate the body. Define the JSON projection with \`defineJsonResource\` from \`@getstrata/core/http/resources\` and use the same callable when building the response. Set \`pagination: true\` when the action uses \`parsePaginationQuery\` and returns \`{ data, meta }\`. The generated CRUD module uses these options. \`kernel.bindModel\` documents the record parameter, missing records and the route's enabled ETag behavior. Use operation metadata for custom parameters and responses. TypeScript types disappear at runtime, so the generator uses the rules and resource declarations it can read.

Use the correct credential for each operation. In a session app, fetch \`/api/v1/auth/csrf\` on the application origin and pass the returned token as \`x-csrf-token\` on writes with the browser's cookies. Opaque API tokens use \`Authorization: Bearer …\` on routes that admit their identity or ability. For workspace routes, use the workspace's approved origin or a token scoped to that workspace. HTML routes stay outside the API contract.
`;
}

function renderReadme(
	projectName: string,
	plan: StarterFeaturePlan,
	starterVersion = STARTER_VERSION,
): string {
	const layers = plan.layers;

	const docker = renderDockerCompose(projectName, plan);

	const next = [`cd ${projectName}`, 'bun install', 'bun strata env:init'];

	if (docker) {
		next.push(plan.decisions.composeUpCommand);
	}

	next.push('bun run db:migrate');

	const extras = [
		...Object.entries(layers.extras)
			.filter(([, on]) => on)
			.map(([key]) => key),
		...(layers.registration ? ['registration'] : []),
		...(layers.passkeys ? ['passkeys'] : []),
		...(plan.decisions.cookie && plan.decisions.token ? ['api-tokens'] : []),
	];

	const dockerServices = plan.services.docker;

	const dockerLabel =
		dockerServices.length > 0 ? dockerServices.join(', ') : 'off (local installs)';

	const image = dockerImageName(projectName);

	return `# ${projectName}

Strata app generated by \`create-strata\` ${starterVersion}. AI coding agents: read [AGENTS.md](AGENTS.md) for this application's structure, selected stack, feature workflow and validation commands. Keep it current as the app evolves.

## Run it

\`\`\`bash
${next.join('\n')}
bun run dev
\`\`\`

${plan.decisions.serverViews ? 'Open http://localhost:3000.' : 'Check the API at http://localhost:3000/ready.'} List commands with \`bun strata help\`. Add \`--verbose\` for a failing command's error and causes.

${plan.decisions.rls ? 'On an empty local database, `db:migrate` creates the default workspace (ID 1). It does not create accounts. For a local administrator, see **Accounts and sign-in**.\n\n' : ''}\`env:init\` creates a private \`.env\` from \`.env.example\` on a fresh clone and adds missing settings when it already exists. Keep \`.env\` out of version control.

${renderSupportingToolsReadme(projectName, plan)}
## Develop

Use \`bun strata doctor\` to check your configured services and \`bun strata tinker\` to run code with your models in scope. For a first resource,
run \`bun strata make:model Product -a\`, review the migration and policy, then
run \`bun strata migrate\` and \`bun strata route:list --path=products\`.
Run \`bun strata test\` for the generated tests. The optional \`--database\`
flag checks isolated test settings before launch. Database tests must still
use the test environment helper to select a disposable database.

- \`src/routes/web.ts\` and \`src/routes/api.ts\`: browser and API routes with their middleware.
- \`src/http/controllers/\` and \`src/http/requests/\`: named HTTP actions and request validation.
- \`src/models/\`: model classes extending \`defineModel(...)\`; register them in \`src/models/register.ts\`.
- \`src/db/migrations/\`: explicit schema changes, applied in file-name order.
- \`src/config/app.ts\`: stack and feature defaults. Environment variables override them. For custom settings, declare an \`environmentSchema\` in \`defineApp\` and add keys to \`.env.example\`. Run \`bun strata env:init\` and \`bun strata secrets:check\`. See the [application settings guide](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md#application-settings).
- \`src/bootstrap/createApp.ts\`: application services and the route entry point. Optional \`src/modules/\` packages add feature composition.

The equivalent \`bun strata make:resource Product --crud\` includes a model, migration, validated controller, resource presenter and policy. The generated module registers its files at boot. If you use an explicit manifest, include the module there. The policy denies access until you define its rules. Use \`bun strata make:controller Catalog --resource\` for action stubs when your own domain service handles persistence, or add \`--model=Product\` to generate actions for an existing model.

Use the model class inside registered business routes. Declare the foreign key in the migration and model before adding the relationship method \`category() { return this.belongsTo(Category, "category_id"); }\`. Register both classes in \`src/models/register.ts\`.

\`\`\`ts
import { DB } from "@getstrata/core/database/model";
import { Product } from "./models/Product.ts";

const products = await Product.with("category").where({ name: "Notebook" }).get();
const product = await DB.transaction(() => Product.create({ name: "Notebook" }));
\`\`\`

In a command that owns a database session, use \`DB.run(database, work)\` around class queries or use \`database.model(Product)\` directly.${plan.decisions.rls ? ' The tenant policy selects the restricted workspace transaction for business routes. In commands, use withWorkspace to select it before running class queries. Keep tenant_id out of request validation and fillable fields.' : ''}

Generate fixtures with \`bun strata make:model Note -mfs\`. The paired factory's \`createNoteFactory(${plan.decisions.rls ? 'tenantId' : ''}).make()\` builds attributes in memory. Call \`.create()\` inside the owned model scope with test data to get a model instance. Use \`.has()\` or \`.for()\` for related fixtures. Pass the child column name for a custom foreign key. Call \`NoteSeeder(selected)\` in the development seed transaction${plan.decisions.rls ? ' for the chosen workspace' : ''}.

Generated policies deny access by default. For grouped CRUD with make:module, review the
migration and implement the module policy. The module registers its own model and grants the
plural resource's list, view, create, update and delete abilities in its index.ts, to ${plan.decisions.tenantTable ? 'workspace administrators and owners under abilities.workspace' : 'administrators under abilities.admin'}; change them there.
Test allowed and denied requests with each supported credential and keep token scopes narrow.

\`dev\` and \`start\` run HTTP only; workers are separate processes. ${plan.decisions.redisQueue ? 'Redis jobs need `bun run queue:work` in another terminal (requires `REDIS_URL`).' : 'The synchronous queue handles jobs inline; no queue worker is needed.'} For durable events, add listeners in \`src/outbox/registry.ts\` and run \`bun run outbox:work\` in another terminal; apps that publish no durable events do not need it. HTTP and workers share the same environment, database, Redis URL and \`APP_KEY_PREFIX\`. Stop them before resetting the development database with \`bun run db:fresh\`.

Register periodic work in \`src/bootstrap/schedule.ts\`. Inspect it with \`bun strata schedule:list\` and invoke \`bun strata schedule:run\` every minute from cron in the app directory, with the same environment as the workers. This includes credential pruning. In development you can run one tick manually. Production uses Redis coordination by default. Missed minutes are skipped unless a task opts into a bounded Redis catch-up window.

Migrations: \`bun run db:migrate\`, \`bun strata migrate:status\` and \`bun strata migrate:rollback\` (outside local, development and test it needs \`--force\`). Use \`migrate --pretend\` to list pending migrations without applying them, and \`migrate:status --json --check\` to check the inventory in automation. Development \`db:fresh\` replaces the application's \`public\` schema and reapplies the files in the current branch. Stop the app and workers first. The starter's own migrations keep stable numbers, so gaps such as 0002 or 0007 belong to features this app did not select.

The starter schema includes \`audit_log\`${plan.decisions.rls ? ', with tenant RLS' : ''}. Write domain events with \`writeAuditEvent\` in the same transaction as the business change; see [audit events and SIEM](https://github.com/EyK-26/strata/blob/main/docs/AUDIT.md).
${
	plan.decisions.serverViews
		? `
## Frontend

Bun renders React on the server. Edit \`resources/js/Pages/Home.tsx\` for the home page
and \`resources/js/Layouts/App.tsx\` for the shared layout. Pass data from a controller
with \`this.views.render("home", { title: "Welcome" }, { request })\`.
The server loads the page registry at startup. Restart it after adding a new page.
`
		: ''
}
${renderIntegrationsReadme(plan)}
## Test

\`bun test\` reads \`TEST_DATABASE_URL\`${plan.decisions.rls ? ' and `TEST_OPERATIONS_DATABASE_URL`' : ''} from \`.env\`: a separate database on the same server, never the development or production one. Create and migrate it once, and again after adding migrations:

\`\`\`sh
bun run db:migrate:test
\`\`\`

After editing a migration that already ran there, \`bun run db:fresh:test\` drops the test schema and migrates it again.

${plan.decisions.rls ? 'The migration creates workspace 1 on an empty test database. ' : ''}Then run \`bun test\`. \`tests/http.test.ts\` skips when its required test database URLs are unset.${plan.layers.ci === 'github' ? ' `.github/workflows/ci.yml` runs the same steps on a PostgreSQL service for every push to main and every pull request, after `bun run check` and `bun run format:check`; commit `bun.lock`, which it installs from.' : ''}

The example boots createApp with migrations disabled and makes socket-free requests through @getstrata/bootstrap/testing, with the array cache, synchronous queue and log mail by default.${plan.decisions.redis ? ' Set `TEST_REDIS_URL` to a separate disposable Redis server to exercise the generated Redis drivers. GitHub CI supplies that service when selected.' : ''} Each app.client() has its own cookies and credentials; withCsrf() fetches the real token endpoint and actingAs({ bearer: token }) uses the application's real guard. Always await app.stop() in finally. See the [testing guide](https://github.com/EyK-26/strata/blob/main/docs/TESTING.md) for workspace and account fixtures, database reset, outbox, mail and schedules.

${renderOpenApiReadme()}
## Deploy

\`Dockerfile\` builds a production image from the committed \`bun.lock\` (run \`bun install\` once and commit the lockfile). Behind a TLS-intercepting proxy, pass its CA as a build secret; it is used only while installing packages and never stored in the image:

\`\`\`bash
docker build -t ${image} .
docker build --secret id=proxy_ca,src=/path/to/proxy-ca.pem -t ${image} .   # behind a proxy
\`\`\`

Keep \`.env.production\` limited to runtime settings. Leave out \`TEST_*\` and put \`MIGRATION_DATABASE_URL\` only in \`.env.migrate\`.${dockerServices.includes('redis') ? ' Set `REDIS_PASSWORD` on the Compose service and use the credential in the application’s `REDIS_URL`.' : plan.decisions.redis ? ' Supply `REDIS_URL` for an external Redis server reachable from the containers.' : ''}

Provision the application database and dedicated roles using the [PostgreSQL provisioning guide](https://github.com/EyK-26/strata/blob/main/docs/POSTGRES-PROVISIONING.md). Supply \`MIGRATION_DATABASE_URL\` and the restricted runtime URL to the migration command. The owner applies schema changes and runtime object grants.${plan.decisions.rls ? ' Grant the dedicated operations role its workspace lookup and enabled feature privileges after migrating and before starting HTTP or workers.' : ''}

\`\`\`bash
docker run --rm --env-file .env.production --env-file .env.migrate ${image} bun ./node_modules/.bin/strata migrate
docker run --rm --stop-timeout 35 -p 3000:3000 --env-file .env.production ${image}
${plan.decisions.redisQueue ? `docker run --rm --stop-timeout 35 --env-file .env.production ${image} bun ./node_modules/.bin/strata queue:work\n` : ''}docker run --rm --stop-timeout 35 --env-file .env.production ${image} bun ./node_modules/.bin/strata outbox:work
\`\`\`

Run the outbox worker only when using durable listeners. Configure HTTP readiness on \`/ready\` and HTTP liveness on \`/live\`. Worker containers have no HTTP probe by default. Configure process supervision for them. For the Redis worker, \`QUEUE_METRICS_PORT\` enables a separate metrics listener with \`/live\`; keep it on loopback or a private network.

The image sets \`APP_ENV=production\`; everything in the Production list below comes from \`.env.production\` or your platform. Choose a stop timeout longer than \`SHUTDOWN_TIMEOUT_MS\` (default 30000 ms); with Compose, use \`stop_grace_period\`. Migrations never seed; \`bun run db:seed:demo\` is development only and refuses production and staging.
${
	usesComposePostgres(plan)
		? `
To try the image against this project's local Compose services, write \`.env.production\` and \`.env.migrate\` with the database host \`postgres\`${dockerServices.includes('redis') ? ' and Redis host `redis`' : ''}. Start the backing services first and provision a dedicated database and rotated logins using the guide above.${dockerServices.includes('redis') ? ' Set the Redis service password in `REDIS_PASSWORD` and use the same credential in `REDIS_URL`.' : ''} Run the migration and grant any required operations access before starting the application containers.

\`\`\`bash
docker compose --profile prod run --rm migrate
${plan.decisions.rls ? '# Apply operations grants on the migrated database here.\n' : ''}docker compose --profile prod up -d app${plan.decisions.redisQueue ? ' queue' : ''}
\`\`\`
`
		: ''
}
Bun >=${SUPPORTED_BUN_VERSION} is required, as is PostgreSQL ${MINIMUM_POSTGRES_MAJOR} or newer and, whenever \`REDIS_URL\` is set, Redis ${GENERATED_REDIS_MINIMUM} or newer (boot refuses an older server); later patch, minor and major releases of each are accepted. \`.bun-version\` and the Docker stages pin Bun ${SUPPORTED_BUN_VERSION}, the toolchain this app is built and tested with. Packages in \`package.json\` use caret ranges on the majors this app was tested with (the Bun types follow the pinned Bun minor), and \`bun.lock\` records the versions you run. The \`@getstrata/*\` packages share one major. Raise the runtime pin, Docker stages and ranges deliberately, refresh and commit the lockfile, and rerun the checks. Updating framework packages does not rewrite this app's files.

## Production

\`createApp\` calls \`assertProductionSecrets()\` unless \`APP_ENV\` is \`local\`, \`development\`, \`dev\`, \`test\`, \`testing\` or \`ci\`. An unset \`APP_ENV\` counts as production unless \`NODE_ENV\` is \`development\` or \`test\`, and \`NODE_ENV=production\` always does. That check fails closed, so read this before your first production boot. Run \`APP_ENV=production bun strata secrets:check\` with the deployment environment first: it applies the same deterministic configuration checks and defaults as boot. Live PostgreSQL and Redis qualification happens during startup and readiness.

- Set \`APP_KEY_PREFIX\` to a unique deployment prefix when sharing Redis with other deployments. HTTP and workers for the same deployment use the same value. The generated default is the project name.
- Give production its own secrets, for example from \`openssl rand -base64 48\` (generate two independent 32-byte keys for \`KMS_ENCRYPTION_KEYRING\`; see the framework encryption rotation guide). The guard rejects the \`change-me\` placeholders in \`.env.example\`, published encryption/lookup keys, and signing secrets shorter than 32 characters.
- Set \`MAIL_DRIVER=smtp\` and the SMTP settings. Production boot rejects any other driver; \`log\` redacts signed links and does not deliver messages. Keep \`MAIL_DRIVER=log\` with \`MAIL_ALLOW_LOG_IN_PRODUCTION=true\` only when the app sends no mail or sends it through an injected Mailer.
- Set \`DATABASE_URL\` to the existing application database using its restricted runtime login. \`APP_DATABASE_URL\`, when set, selects the runtime URL instead. Keep migration/provisioning administrator credentials in the separate deploy command.\n- Set \`APP_URL\` to the public origin (for example \`https://app.example.com\`). Signed links and redirects are built from it. ${plan.decisions.sessionSecret ? 'Browser forms are accepted from this origin in production, including behind a TLS-terminating proxy. Set `CSRF_TARGET_ORIGIN` to this origin to require a matching `Host`. Leave it unset when serving several hostnames.' : ''}
- Keep \`AUTH_DEV_HEADERS=false\` (the default in \`src/config/app.ts\`); production refuses any other value.
- Routes declared with \`kernel.route(handler, { auth: "public-read" })\` follow \`FEATURE_PUBLIC_READS\`. The generated \`false\` default requires login; \`true\` permits anonymous reads. Keep \`TENANT_DEV_HEADERS=false\` in production. See the framework TENANCY guide for proxy trust and rollout.
- Add explicitly approved application headers with \`CORS_ADDITIONAL_ALLOWED_HEADERS=Idempotency-Key,X-Correlation-Id\`; this extends the defaults, validates header names and never reflects requested headers. OpenAPI metadata does not grant CORS access.
- Cross-origin browser calls are off in production until you set \`CORS_ALLOWED_ORIGINS\` to explicit origins. A \`*\` entry is rejected. Non-browser clients are unaffected.
- Behind a reverse proxy or load balancer, set \`TRUSTED_PROXIES\` to its addresses or CIDR ranges (or \`TRUSTED_PROXY_HOPS\` to the number of proxies) so throttles, logs and session records see the client address instead of the proxy. \`X-Forwarded-For\` is read from the right and stops at the first address that is not a trusted proxy. Use hop mode only when the app is reachable through those proxies alone. \`X-Forwarded-Host\` is believed only with \`TRUST_FORWARDED_HOST=true\`, from a listed proxy that overwrites the header.
${plan.decisions.dedicatedSigningSecret ? '- Set `SIGNED_URL_SECRET` to 32+ characters.\n' : ''}${plan.decisions.sessionSecret ? '- Set `SESSION_SECRET` to 32+ characters.\n' : ''}- Set \`TOKEN_HASH_PEPPER\` to 32+ characters. It keys password reset and verification tokens, MFA recovery codes and API tokens.
${plan.decisions.rls ? '- Guest pages (`/`, `/login`, `/register`) run in the workspace their hostname maps to in `createPublicTenancy` in `src/bootstrap/createApp.ts`. As generated, only the `APP_URL` host maps to workspace 1, so a guest request for any other hostname answers 403. Add each public hostname there, and create the workspace before the first request.\n' : ''}${plan.decisions.token ? '- API tokens expire after `API_TOKEN_DEFAULT_EXPIRY_DAYS` days, 30 by default in `src/config/app.ts`.\n' : ''}${layers.extras.scim ? '- Set `SCIM_TENANT_TOKENS` or `SCIM_BEARER_TOKEN` and use `/scim/v2` as the provisioning base URL. Read the [SCIM guide](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md#scim-20-feature_scimtrue).\n' : ''}${layers.extras.metrics ? '- Set `METRICS_TOKEN`.\n' : ''}${layers.extras.oauthGithub ? '- Set `OAUTH_STATE_SECRET` and `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`.\n' : ''}${layers.extras.oidc ? '- Set `OAUTH_STATE_SECRET`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`. Loopback issuers work outside production; set `OIDC_ALLOW_PRIVATE=true` for other private IdPs.\n' : ''}${layers.extras.billing ? '- Set `STRIPE_WEBHOOK_SECRET` when `FEATURE_BILLING=true`.\n' : ''}${
		plan.decisions.rls
			? `- \`DATABASE_URL\` must be a \`NOBYPASSRLS\` role, not the \`postgres\` superuser. Generated apps create \`${GENERATED_POSTGRES_APP_ROLE}\` via \`db/ensure-postgres-app-role.sql\` (and Compose init on first empty volume). \`MIGRATION_DATABASE_URL\` belongs only to the migration process in production. HTTP/workers connect to the existing role without admin credentials or role/password writes. Production boot rejects username \`postgres\` or \`root\`, then inspects \`pg_roles\` for \`rolsuper\` / \`rolbypassrls\`.
- Set \`OPERATIONS_DATABASE_URL\` for a different, non-superuser \`BYPASSRLS\` login on the same host, port and database as the selected runtime URL (\`APP_DATABASE_URL\` when supplied, otherwise \`DATABASE_URL\`). HTTP, worker and command boots require it for owned system work; ordinary requests keep the restricted runtime identity. The runtime role must not be able to assume the operations role. Provision roles and table/sequence grants before boot, and keep these credentials private. See the framework [PostgreSQL provisioning guide](https://github.com/EyK-26/strata/blob/main/docs/POSTGRES-PROVISIONING.md).
- Row-level security does not apply to foreign keys, owner-rights views or \`SECURITY DEFINER\` functions. Reference a tenant-owned table with a tenant-scoped key (\`table.foreignId("task_id").constrainedToTenant("tasks")\`, which needs \`UNIQUE (tenant_id, id)\` on the parent), create views \`WITH (security_invoker = true)\`, and keep \`SECURITY DEFINER\` functions away from tenant tables. \`bun run db:migrate\` fails when runtime grants would expose an unisolated relation or a foreign key omits the tenant column pair. Declare intentionally shared managed tables with \`shared: true\` in \`src/db/runtimeGrants.ts\`. See [tenancy and row-level security](https://github.com/EyK-26/strata/blob/main/docs/TENANCY.md).
`
			: ''
	}
Development, test and production boots leave the schema unchanged by default. Run \`bun run db:migrate\` before starting the server or use \`bun strata dev --migrate\` for local development. Run migrations separately during deployment. \`GET /ready\` and \`GET /health\` return 503 until all migrations in the deployed code are recorded with their current checksums and dependency checks pass. Use \`GET /live\` to check only whether HTTP responds.

## Reference

| Layer | Choice |
|-------|--------|
| Frontend | \`${layers.frontend}\` |
| Database | \`postgres\` |
| Auth | \`${layers.auth}\` |
| Tenancy | \`${layers.tenancy}\` |
| Cache | \`${layers.cache}\` |
| Queue | \`${layers.queue}\` |
| Mail | \`${layers.mail}\` |
| Docker Compose | ${dockerLabel} |
${extras.length > 0 ? `| Extras | ${extras.join(', ')} |\n` : ''}
Framework guides: [Building apps](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md), [Auth](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md), [Starter](https://github.com/EyK-26/strata/blob/main/docs/STARTER.md), [Integrations](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md).

### Database

Use separate development databases and roles for independent projects. Changing a shared PostgreSQL login password affects every database on that server.\n\nThe app uses the database named in \`DATABASE_URL\` and creates it on first migrate when the migration role may. Set \`APP_DATABASE_URL\` only when the app should use a different runtime URL than \`DATABASE_URL\`.${
		usesComposePostgres(plan)
			? ` \`DATABASE_URL\` uses \`${GENERATED_POSTGRES_APP_ROLE}\` (\`NOSUPERUSER\` \`NOBYPASSRLS\`). Compose runs \`db/ensure-postgres-app-role.sql\` on a fresh volume; to repair roles on an existing volume, run \`docker compose exec -T postgres psql -U postgres -d ${appDatabaseName(projectName)} < db/ensure-postgres-app-role.sql\`. The \`postgres\` superuser is for migrations and Adminer only.`
			: ''
	}

### HTTP limits

Requests have 9 seconds to produce response headers. Set \`server.requestDeadlineMs\` in \`defineApp\` to change this or use a route's \`request.deadlineMs\` for one endpoint. A body can be up to 1 MiB by default. Set \`MAX_REQUEST_BODY_BYTES\` to change that ceiling and give upload routes an explicit body limit that includes multipart overhead. The default API throttle is 120 requests per minute for each identity, HTTP method and registered route. Login defaults to 100 attempts per 60 seconds locally and 5 per 15 minutes in production. Registration defaults to 100 per 60 seconds locally and 10 per 60 seconds in production. See \`.env.example\` and the [HTTP guide](https://github.com/EyK-26/strata/blob/main/docs/NATIVE-HTTP.md).

### Accounts and sign-in

${layers.passkeys ? 'Passkeys require the exact HTTPS browser origin in `APP_URL` (localhost HTTP is supported for development). Password recovery clears saved passkeys. Enrolled MFA still applies. Read the [passkey API and recovery guide](https://github.com/EyK-26/strata/blob/main/docs/PASSKEYS.md).\n\n' : ''}See \`src/config/auth.ts\` for installed guards. Public registration is ${layers.registration ? 'on' : 'off'} by default (\`FEATURE_REGISTRATION\` in \`src/config/app.ts\`); the environment can override it. ${plan.decisions.mfa && plan.decisions.emailVerification ? 'Verify the email address and enroll MFA before using administrator privileges.' : 'Privileged access requires a verified email and MFA. Provide both before enabling administrator access.'}

${accountSetup(plan)}

${plan.decisions.rls ? 'Public registration creates an account. A workspace administrator can invite its email, before or after it registers, and the verified account accepts on the selected workspace host. A public community can explicitly pass `workspace: "invite"` to the registration workflow. Account responses show platform role, selected workspace role and effective abilities. An operations user can suspend a workspace by setting `tenant.status` to `suspended`; set it to `active` to reopen it.\n' : ''}

Use \`POST /api/v1/auth/credentials\` to list credentials. ${plan.decisions.cookie ? 'Use a signed-in browser session with CSRF and provide `{ password }` or a recent confirmation for that session.' : 'Send the current opaque token and `{ password }`.'} Include a listed handle as \`revoke\` to remove it.${plan.decisions.rls ? ' The approved host selects the workspace. This account endpoint can be used before joining it. Workspace business actions require active membership and the relevant permissions.' : ''} A successful password change or a change to a different email address revokes all current sessions and opaque tokens. Sign in again after the change. See the [authentication guide](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md#credential-management).

${renderInstallers(plan, starterVersion)}

Use \`services.accounts.emailColumns(email)\` to write the stored address and its lookup together. Sign-in and email uniqueness use \`users.email_lookup\`. ${plan.decisions.rls ? 'The RLS account identifier uses that column too. ' : ''}To turn on email encryption, deploy \`KMS_ENCRYPTION_KEYRING\` to every process, stop HTTP processes and workers, set \`FEATURE_FIELD_ENCRYPTION=true\` and run \`bun strata encryption:rotate\` before restarting. For future encryption-key rotations, keep the lookup key unchanged and retain keys for records and backups that still need them. Follow the [field encryption guide](https://github.com/EyK-26/strata/blob/main/docs/ENCRYPTION-ROTATION.md).${plan.decisions.oidc || plan.decisions.saml ? ' OIDC and SAML use durable provider subject bindings. Existing accounts require an explicit operator link. Configure the provider and its workspace using the [enterprise integration guide](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md#enterprise-account-ownership-and-workspace-configuration).' : ''}

${
	plan.decisions.initialAdmin
		? `
${plan.decisions.rls ? 'After migrating, run `bun strata workspace:create approved-slug` using an operations role authorized to create workspaces. Replace `--tenant 1` below with its returned ID or an existing approved workspace ID. Configure the production host resolver for that workspace.\n\n' : ''}For the first production admin, apply migrations and run \`bun strata auth:provision-admin --email operator@example.test --name "Initial Operator" --password-stdin${plan.decisions.tenantTable ? ' --tenant 1' : ''} < /run/secrets/initial_admin_password\` before admitting traffic. Supply your own private secret-manager-mounted file, not a demo password. Passwords require at least 16 characters and at most 256 UTF-8 bytes. It refuses an existing admin, a previously claimed installation or an account with the requested email. Other ordinary accounts may already exist. It records a transactional one-time claim and does not mark email verified or enroll MFA. Additional admins and recovery remain explicit application administration. The command does not migrate or seed automatically.

On an empty disposable local database, run the same command with \`--local-mfa\`${plan.decisions.rls ? ' and `--tenant 1`' : ''}. Pass your private local password through stdin. Import the printed private URI into your authenticator and sign in with a current code. This option verifies the new account and enrolls MFA in the provisioning transaction.

Sign in with the provisioned email and password at \`POST /api/v1/auth/login\`. ${plan.decisions.cookie ? `Fetch a CSRF token before login and refresh it after login. Keep the session cookie and send \`POST /api/v1/auth/verification-notification\`. ${plan.decisions.htmlCookieAccounts ? 'Open the signed browser link while still signed in to that account.' : 'POST to the signed URL from the email with the current CSRF cookie and token.'} Confirm the current password with \`POST /api/v1/auth/confirm-password\`.` : 'Use the returned bearer token for `POST /api/v1/auth/verification-notification`. POST to the exact signed URL in the email to verify the address. Confirm the current password with `POST /api/v1/auth/confirm-password` and send the returned value as `X-Password-Confirmation`.'} Fetch a setup proposal with \`GET /api/v1/auth/mfa\`, add its URI to an authenticator and submit \`{ code, setupToken }\` ${plan.decisions.cookie ? 'with the confirmation cookie and current CSRF token' : 'with the current bearer token and that header'} to \`POST /api/v1/auth/mfa\`. Store the recovery codes and keep ${plan.decisions.cookie ? 'the replacement session cookie. Fetch a fresh CSRF token before another JSON write' : 'the replacement identity-only token. To use a token with abilities, sign in again with a fresh MFA proof and request the needed abilities'}.
`
		: ''
}${plan.decisions.initialAdmin && plan.decisions.tenantUsers ? 'The first administrator owns the selected workspace. Define named workspace abilities in `workspaceGrants` in `src/config/auth.ts`. A verified owner or administrator with MFA receives `workspace:manage` there. Platform privileges never replace active membership.\n' : ''}

Run \`bun run db:seed:demo\` after migrating to create the local member \`demo@example.com\` with password \`StrataDemo!ChangeMe\`. It reports whether the account already exists. Use \`auth:provision-admin --local-mfa\` when you need administrator abilities locally.
${
	plan.decisions.htmlCookieAccounts
		? `
Edit the account pages in \`resources/js/Pages/Auth\`, error pages in \`resources/js/Pages/Errors\` and the stylesheet in \`public/assets/site.css\`. React renders these pages on the server. They work with native links and forms. Add an explicit browser script when a page needs client-side interaction.

- Welcome: \`/\`
- Sign in: \`/login\`
- Register when enabled: \`/register\`
- Forgot password: \`/forgot-password\`
- Reset password: signed \`/reset-password\`
${layers.extras.emailVerification ? '- Verify email: open the signed `/email/verify` link. When you are signed in to that account, verification returns you to `/`. Otherwise it sends you to `/login` without creating or changing a session.\n' : ''}${layers.extras.mfa ? '- MFA challenge: `/login/mfa` and setup: `/account/mfa`\n' : ''}${layers.extras.oauthGithub ? '- GitHub: `/auth/github` (needs `FEATURE_OAUTH=true`). Failures on the callback are JSON, not the login page. Uses PKCE (`S256`): signed state and the code verifier live in the AES-256-GCM encrypted HttpOnly `oauth_pkce` cookie, which binds the state to the browser. The callback requires the matching cookie and clears it.\n' : ''}${layers.extras.oidc ? '- OIDC: `/auth/oidc` (needs `FEATURE_OAUTH=true` and a connection for the selected workspace and host). AES-256-GCM encrypted PKCE cookie `oidc_pkce`. OIDC discovery and JWKS are cached per workspace connection. Discovery must declare the configured issuer and token times allow sixty seconds of clock skew. Browser failures return to sign-in.\n' : ''}
The cookie defaults to \`<APP_KEY_PREFIX>_session\`. Forms send CSRF as \`_token\`.

${plan.decisions.saml ? 'SAML starts at `/auth/saml`, uses PostgreSQL request correlation and a dedicated HttpOnly `SameSite=None; Secure` cookie for each flow, and serves service provider metadata at `/auth/saml/metadata`. Set `FEATURE_SAML=true` after configuring the provider. Use HTTPS for browser testing outside loopback.\n' : ''}
${plan.decisions.oidc || plan.decisions.saml ? 'Use the [provider setup and troubleshooting guide](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md#configure-a-provider-and-verify-sign-in) for Entra, Okta and workspace sign-in. For one workspace, `ENTERPRISE_SSO_SESSION_MAX_AGE_SECONDS` limits the local session lifetime and increasing `ENTERPRISE_SSO_SESSION_REVISION` revokes local sessions on deployment. For multiple workspaces set `sessionMaxAgeSeconds` and `sessionRevision` per entry in `ENTERPRISE_SSO_WORKSPACES`.\n\n' : ''}${plan.decisions.saml || plan.decisions.github || plan.decisions.oidc ? 'Browser state cookies use `__Host-` names in production for issue, verification and clearing. Each provider uses a separate purpose key.\n' : ''}
${plan.decisions.oidc ? 'The PKCE cookie encrypts the bound state, nonce, verifier and ten-minute lifetime.\n' : ''}
`
		: ''
}${
		plan.decisions.jsonCookieAccounts
			? `
JSON cookie account flows: when enabled, register through \`POST /api/v1/auth/register\` (neutral 201), sign in through \`POST /api/v1/auth/login\` (session cookie), and read \`GET /api/v1/auth/me\`. Request a password reset through \`POST /api/v1/auth/forgot-password\`, then submit \`{ password }\` to signed \`POST /api/v1/auth/reset-password\`. ${layers.extras.emailVerification ? 'For JSON verification use signed `POST /api/v1/auth/verify-email`. To resend, use `POST /api/v1/auth/verification-notification` while signed in. ' : ''}${plan.decisions.htmlCookieAccounts ? 'To use a browser link through JSON, keep the original origin and signed query, use the matching JSON endpoint, and send the current CSRF cookie and token.' : 'Send the original signed query on the link’s origin with the current CSRF cookie and token.'}
${layers.extras.mfa ? 'MFA setup: confirm the current password through `POST /api/v1/auth/confirm-password`, fetch `GET /api/v1/auth/mfa`, then submit `{ code, setupToken }` to `POST /api/v1/auth/mfa` with the same session and confirmation cookie. Store the recovery codes, keep the replacement session and refresh CSRF. Future sign-ins use `mfa_code` with a current TOTP or a one-use recovery code. A missing code for an enrolled account returns JSON 401 `mfa_required`.\n' : ''}
The JSON endpoints return private, non-cacheable responses. See the [authentication guide](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md#json-cookie-account-lifecycle) for credential and MFA management endpoints.
`
			: ''
	}${
		plan.decisions.token
			? `
Opaque token login uses \`POST ${plan.decisions.tokenLoginPath}\` with \`{ "email", "password" }\`. Optional fields include \`token_name\`, \`abilities\`, \`expires_in_days\` and \`mfa_code\`. Omitted abilities grant identity only on routes that declare \`token: "identity"\`. Application actions declare an explicit \`ability\` (\`kernel.resource\` derives \`<resource>:<action>\`) and apply their application policy. Send \`Authorization: Bearer <token>\` after login.${plan.decisions.cookie ? ' Fetch and send a CSRF token before anonymous login on this combined cookie and token app.' : ' Submit the JSON login directly over HTTPS. This bearer-only API does not require an Origin header or cookies.'}

${plan.decisions.mfa && !plan.decisions.cookie ? `Confirm the password with \`POST /api/v1/auth/confirm-password\` and send the returned value as \`X-Password-Confirmation\`. Request setup with \`GET /api/v1/auth/mfa\`, then send \`{ code, setupToken }\` to \`POST /api/v1/auth/mfa\`. Save the recovery codes and use the replacement identity-only token from the response. Sign in again with a fresh MFA proof to request a token with abilities. See the ${plan.decisions.apiDocs ? '[generated API guide](docs/API.md)' : '[authentication guide](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md#json-cookie-account-lifecycle)'} for MFA management.` : ''}
`
			: ''
	}${
		layers.extras.metrics
			? `
Prometheus scrape: \`GET /metrics\` with \`Authorization: Bearer <METRICS_TOKEN>\`. The token is required in every environment whenever \`METRICS_TOKEN\` is set, and the generated \`.env\` sets one, so local requests without it get 404. Production refuses every scrape when \`METRICS_TOKEN\` is unset.

For queue and durable delivery observations, see the [runtime metrics guide](https://github.com/EyK-26/strata/blob/main/docs/RUNTIME-METRICS.md).

`
			: ''
	}`;
}

/** Installers for capabilities this app lacks, from the create-strata major that generated it. */
function renderInstallers(plan: StarterFeaturePlan, starterVersion: string): string {
	const major = starterVersion.split('.')[0];

	const missing = [
		...(plan.layers.extras.scim ? [] : ['`install:scim` for provisioning']),
		...(plan.decisions.serverViews && !plan.layers.extras.oidc
			? ['`install:oidc` for OIDC sign-in']
			: []),
		...(plan.decisions.serverViews && !plan.decisions.saml
			? ['`install:saml` for SAML sign-in']
			: []),
		...(plan.decisions.serverViews && plan.layers.auth === 'cookie'
			? ['`install:api` for external API tokens']
			: []),
		...(plan.layers.passkeys ? [] : ['`install:passkeys` for passkeys']),
	];

	return missing.length === 0
		? ''
		: `Add a capability later with \`bunx create-strata@${major} <installer>\` from the app root (use the major that generated this app): ${missing.join(', ')}. It lists the files it changes, refuses local edits to them, and adds new settings to \`.env\` with fresh values. Then run \`bun install\` and \`bun run db:migrate\`.`;
}

export { GENERATED_REDIS_MINIMUM, renderApiDocs, renderReadme };
