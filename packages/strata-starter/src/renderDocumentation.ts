import { SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import { GENERATED_POSTGRES_APP_ROLE, usesComposePostgres } from './databaseDefaults.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { dockerImageName, renderDockerCompose } from './renderDocker.ts';
import { renderSupportingToolsReadme } from './renderSupportingTools.ts';
import type { GenerateOptions } from './types.ts';

const accountSetup = `For anonymous and cookie-authenticated JSON writes, including login, fetch \`GET /api/v1/auth/csrf\` first. Keep its cookie and send the JSON \`token\` as \`X-CSRF-Token\`. The \`Origin\` header must match the request URL’s origin (scheme, host and port) as seen by the server. In production it may also match the origin of \`APP_URL\`, so forms keep working when TLS terminates at a proxy. An explicit \`CSRF_TARGET_ORIGIN\` replaces both with that single origin and also requires a matching \`Host\`. Browsers supply the calling page’s origin. For a local CLI client, include \`Origin: http://localhost:3000\` when using that origin.

\`MAIL_DRIVER=log\` redacts signed links. To test verification and password reset locally, start Mailpit and set these values in \`.env\` for an app running on the same host. Restart the app, request a fresh link and open the Mailpit inbox at http://localhost:8025.

\`\`\`dotenv
MAIL_DRIVER=smtp
MAIL_HOST=127.0.0.1
MAIL_PORT=1025
MAIL_FROM=noreply@example.test
MAIL_SECURE=false
MAIL_ALLOW_INSECURE_LOCAL=true
\`\`\`

Use these plaintext settings only for local loopback delivery.`;

/**
 * Written per layer so it can only list routes this app actually serves.
 * A static template drifts the moment the auth stack changes.
 */
function renderApiDocs(projectName: string, plan: StarterFeaturePlan): string {
	const layers = plan.layers;

	const tokenPath = plan.decisions.tokenLoginPath;

	const rows = ['| Method | Path | Notes |', '| --- | --- | --- |'];

	rows.push(
		'| `GET` | `/health` | Plain text `ok` (200) when configured database/Redis checks succeed and the starter schema migration is recorded in `framework_migrations`. This infrastructure probe runs outside API auth/tenancy admission, never selects a tenant or bypasses RLS, and returns no rows. `degraded` (503) when a dependency or schema check fails. Docker HEALTHCHECK uses this path. |',
		'| `GET` | `/ready` | JSON from the framework: `{"status":"ready","checks":{"database":"ok","redis":"skipped"}}` (200) or `not_ready` (503). `redis` is `ok` or `error` when `REDIS_URL` is set and `skipped` otherwise. It does not check the schema, so use `/health` as the deploy gate. |',
	);

	if (plan.decisions.token) {
		rows.push(
			`| \`POST\` | \`${tokenPath}\` | \`{ email, password, token_name?, abilities?, mfa_code? }\` returns \`{ token, expires_at }\`. Requires \`GET /api/v1/auth/csrf\` then \`X-CSRF-Token\`. |`,
			plan.decisions.cookie
				? '| `GET` | `/api/v1/auth/me` | Current user from the session or bearer token. |'
				: '| `GET` | `/api/v1/auth/me` | Requires `Authorization: Bearer <token>`. |',
		);
	}

	if (plan.decisions.jwt) {
		rows.push(
			'| `POST` | `/api/auth/token` | Mints a short-lived JWT. Not an HTML session. Requires CSRF like JSON login. |',
		);
	}

	if (plan.decisions.users) {
		rows.push(
			'| `POST` | `/api/v1/auth/register` | When `FEATURE_REGISTRATION=true`, returns neutral `{ ok: true }` (201). Sign in separately. |',
			'| `POST` | `/api/v1/auth/forgot-password` | Sends a signed reset link through the mail driver. |',
			'| `POST` | `/api/v1/auth/reset-password` | Consumes the signed link. |',
			...(plan.decisions.bearerApi
				? ['| `GET` | `/api/user` | Current user for the active guard. |']
				: []),
		);
	}

	if (plan.decisions.users) {
		rows.push(
			'| `GET` | `/api/v1/auth/csrf` | Issues the CSRF cookie and JSON token for unauthenticated writes. |',
		);
	}

	if (plan.decisions.cookie) {
		rows.push(
			'| `POST` | `/api/v1/auth/login` | `{ email, password }` sets the session cookie and returns `{ ok: true }`. Requires CSRF. |',
		);

		if (!plan.decisions.token) {
			rows.push('| `GET` | `/api/v1/auth/me` | Current user from the session cookie. |');
		}
	}

	if (plan.decisions.emailVerification) {
		rows.push(
			'| `POST` | `/api/v1/auth/verify-email` | Consumes the signed verification token; requires CSRF. |',
		);
	}

	if (plan.decisions.cookie || plan.decisions.token) {
		rows.push(
			'| `POST` | `/api/v1/auth/credentials` | Confirm with `{ password }` to list credentials. Include a returned handle as `revoke` to revoke it. |',
		);
	}

	if (
		plan.decisions.cookieVerification ||
		(plan.decisions.token && plan.decisions.emailVerification)
	) {
		rows.push(
			'| `POST` | `/api/v1/auth/verification-notification` | Authenticated owner resend; verification is not required. Requires CSRF. |',
		);
	}

	if (plan.decisions.pendingMfa) {
		rows.push(
			'| `POST` | `/api/v1/auth/confirm-password` | Confirm the password for the verified session or API credential and keep the returned confirmation cookie. Cookie authentication requires CSRF. |',
			'| `GET` | `/api/v1/auth/mfa` | For a verified account, returns a fresh proposed `{ secret, otpauth }`. |',
			'| `POST` | `/api/v1/auth/mfa` | `{ secret, code }` enables MFA and returns `{ recoveryCodes }` once. Send the confirmation cookie with the same credential. Cookie authentication also requires CSRF. Enrollment revokes prior credentials. Login again with `mfa_code`. |',
		);
	}

	if (plan.decisions.token && !plan.decisions.cookie && plan.decisions.mfa) {
		rows.push(
			'| `GET` | `/api/v1/auth/mfa` | Request a proposed secret and enrollment URI with a verified bearer account. |',
			'| `POST` | `/api/v1/auth/mfa` | Submit `{ password, secret, code }`. Save the returned recovery codes and sign in again with `mfa_code`. |',
		);
	}

	if (layers.extras.metrics) {
		rows.push(
			'| `GET` | `/metrics` | Prometheus text. Requires `Authorization: Bearer <METRICS_TOKEN>` in every environment; the generated `.env` sets the token. |',
		);
	}

	if (layers.extras.billing) {
		rows.push(
			"| `POST` | `/billing/webhooks/stripe` | The route declares `csrf: 'exempt'`, verifies the Stripe signature, rejects bodies that are not event objects (400) and applies each event id once (`stripe_webhook_event`). Plan sync is yours. |",
			'| `GET` | `/api/v1/billing/subscription` | Current tenant (or first) subscription row. |',
		);
	}

	if (layers.extras.webhooks) {
		rows.push(
			'| (job) | `webhook.dispatch` | Discovered from `src/jobs/dispatchOutboundWebhookJob.ts`. No HTTP route; call `dispatchWebhook` from your own routes or listeners. |',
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

	const authNote = !plan.decisions.users
		? `Auth is \`headers\`. Send \`x-authenticated-user-id\` (and optional \`x-authenticated-user-role\`) for local work and tests. There are no login endpoints and no \`users\` table. Production must set \`AUTH_DEV_HEADERS=false\`, which turns those headers off and leaves you without a guard, so pick another auth layer before you ship.`
		: plan.decisions.token
			? `Sign in with \`GET /api/v1/auth/csrf\` then \`POST ${tokenPath}\` (send \`X-CSRF-Token\`), then send \`Authorization: Bearer <token>\` on every request. Tokens are stored hashed in \`api_tokens\` and expire after \`API_TOKEN_DEFAULT_EXPIRY_DAYS\` (30 in \`.env.example\`). The response includes \`expires_at\`.`
			: plan.decisions.cookie
				? `Sign in with \`GET /api/v1/auth/csrf\` then \`POST /api/v1/auth/login\`; preserve the session and CSRF cookies. The response sets a cookie and returns \`{ ok: true }\`. API mode does not serve HTML login or registration forms.`
				: `Mint a JWT with \`POST /api/auth/token\`, then send \`Authorization: Bearer <jwt>\`. JWTs expire; re-mint rather than refreshing in place.`;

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
${plan.decisions.users ? `\n${accountSetup}\n` : ''}

## Adding a route

Put HTTP actions in \`src/http/controllers/\` and register their paths and middleware in \`src/routes/api.ts\` or \`src/routes/web.ts\`. The bootstrap loads these route files once. Controllers inject stable dependencies through their constructors and declare readonly arrow-field actions. Actions receive Bun's native \`Request\` and typed execution ports only when needed.

\`\`\`sh
bun strata make:model Product
bun strata make:controller ProductController
bun strata make:request StoreProductRequest
bun strata make:migration create_products
\`\`\`

Add model fields and fillable attributes, register the model in \`src/models/register.ts\`, and define its table in the migration. Register controller actions through \`context.kernel.route(handler, { auth: "required" })\` in the API route map. This preserves authentication and the selected tenant policy. Use the handler's \`database\` port to bind your model to the current request. Account credential validation and workflows are provided by the framework.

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
		plan.decisions.saml ? 'SAML cookie login (`/auth/saml`, HTTPS required)' : null,
		layers.extras.billing
			? 'Stripe billing stub (`POST /billing/webhooks/stripe`, `GET /api/v1/billing/subscription`)'
			: null,
		layers.extras.webhooks
			? 'Outbound webhooks (explicit event dispatcher + `webhook.dispatch` job)'
			: null,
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
			'This app did not pass those flags. Turn a flag on and re-run `create-strata`, or copy the commented env block and add the integration controller and routes yourself.',
			'',
		);
	}

	if (layers.extras.webhooks) {
		lines.push(
			'Call `dispatchWebhook({ database, queue, options }, event, data)` from `src/webhooks/dispatchWebhook.ts` after your domain transaction commits. Supply an explicit public payload; never send account credentials. In a route factory, `const webhooks = webhookDispatchPorts(context)` resolves the queue and options (`APPLICATION_QUEUE`, `APPLICATION_WEBHOOKS`) once; a handler then calls `dispatchWebhook({ ...webhooks, database: ports.database }, "order.created", { id })`. Listener declarations can depend on the same two tokens. The dispatcher queues one delivery per active subscription matching the event name or `*`; use a commit-aware model listener or outbox handler for transactional changes. The queued job carries only the subscription id: the worker reads the URL and secret when it sends.',
			'',
			'Each delivery is signed in one header (`WEBHOOK_SIGNATURE_HEADER`, default `x-<APP_KEY_PREFIX>-signature`): `t=<unix seconds>,id=<delivery id>,v1=<signature>`, where `v1` is the hex HMAC-SHA256 of `<t>.<id>.<raw body>` with the subscription secret. The id stays the same across retries. Receivers check it with `verifyWebhookSignature(rawBody, header, secret)` from `@getstrata/core/security/webhookSignature` (five-minute tolerance by default) and drop ids they have already processed.',
			'',
		);
	}

	return `${lines.join('\n')}\n`;
}

function renderOpenApiReadme(): string {
	return `## OpenAPI

After you add routes, regenerate and commit the spec so CI can catch drift:

\`\`\`bash
bun strata openapi:generate
bun strata openapi:check
\`\`\`

Put \`openapi:check\` in CI. A failure means \`docs/openapi.json\` does not match the live JSON API route map (billing, auth, webhooks, and anything else you added).

\`openapi:generate\` lists API routes only. HTML admin and storefront paths are not in that file.
`;
}

function renderReadmeIntro(
	projectName: string,
	options: Pick<GenerateOptions, 'inRepoExample' | 'dogfood'>,
): string {
	if (options.dogfood) {
		return `# ${projectName}

This generated app is an internal acceptance fixture (migrate, seed, boot, OpenAPI, smoke). It is not a product. Framework CI generates disposable fixtures; product dogfood lives in the separate strata-shop repository. Start a product app with \`bunx create-strata\`.
`;
	}

	if (options.inRepoExample) {
		return `# ${projectName}

This is a generated sibling layer map. It is not a product and it is not CI dogfood. Framework CI generates disposable acceptance fixtures; product dogfood lives in the separate strata-shop repository. Start a product app with \`bunx create-strata\`.
`;
	}

	return `# ${projectName}

Strata app generated by \`create-strata\`.
`;
}

function firstWorkspace(database: 'development' | 'test'): string {
	const variable = database === 'test' ? 'TEST_OPERATIONS_DATABASE_URL' : 'OPERATIONS_DATABASE_URL';

	return `Guest routes require the default workspace (tenant ID 1). Run this once on a freshly migrated, empty ${database} database. It creates no users. Verify the returned ID is 1. Skip this step on subsequent runs. It connects with \`${variable}\`: the runtime role cannot write the \`tenant\` table.

\`\`\`sh
bun - <<'JS'
const url = Bun.env.${variable};
if (!url?.trim()) throw new Error("Missing ${variable}");
const db = new Bun.SQL(url);
try {
  const [workspace] = await db\`INSERT INTO tenant (slug) VALUES ('default') RETURNING id;\`;
  console.log(workspace.id);
} finally {
  await db.close();
}
JS
\`\`\`
`;
}

function renderReadme(
	projectName: string,
	plan: StarterFeaturePlan,
	options: Pick<GenerateOptions, 'inRepoExample' | 'dogfood'> = {},
): string {
	const layers = plan.layers;

	const docker = renderDockerCompose(projectName, plan);

	const next = [`cd ${projectName}`];

	if (docker) {
		next.push(plan.decisions.composeUpCommand);
	}

	next.push('bun install');

	next.push('bun run db:migrate');

	const extras = Object.entries(layers.extras)
		.filter(([, on]) => on)
		.map(([key]) => key);

	const dockerServices = plan.services.docker;

	const neededTools = plan.services.required;

	const dockerLabel =
		neededTools.length === 0
			? 'not needed'
			: dockerServices.length > 0
				? dockerServices.join(', ')
				: 'off (local installs)';

	return `${renderReadmeIntro(projectName, options)}
The CLI creates a private \`.env\` with fresh application keys. Review service and provider credentials before starting. Keep it private; \`.env.example\` contains reproducible placeholders and must not overwrite your keys.

AI coding agents: read [AGENTS.md](AGENTS.md) for this application's structure,
selected stack, feature workflow and validation commands. Keep it current as the app evolves.


## HTTP tests

After installing dependencies and starting PostgreSQL, export \`TEST_DATABASE_URL\` (restricted runtime role)${plan.decisions.rls ? ',' : ' and'} \`TEST_MIGRATION_DATABASE_URL\` (migration owner)${plan.decisions.rls ? ' and `TEST_OPERATIONS_DATABASE_URL` (separate operations role)' : ''} for the same dedicated test database in your private shell environment. Use a different database from development and production. Keep the application keys private.

Migrate from the app root. The subshell overrides both runtime URL settings for this command only. \`TEST_MIGRATION_DATABASE_URL\` is a shell variable for this example, never required by the HTTP test.

\`\`\`sh
(
  export DATABASE_URL="\${TEST_DATABASE_URL:?required}"
  export APP_DATABASE_URL="$DATABASE_URL"
  export MIGRATION_DATABASE_URL="\${TEST_MIGRATION_DATABASE_URL:?required}"
${plan.decisions.rls ? `  export OPERATIONS_DATABASE_URL="\${TEST_OPERATIONS_DATABASE_URL:?required}"\n` : ''}  bun run db:migrate
)
\`\`\`

${plan.decisions.rls ? `${firstWorkspace('test')}\n` : ''}Run \`bun test tests/http.test.ts\`. The example skips if \`TEST_DATABASE_URL\`${plan.decisions.rls ? ' or `TEST_OPERATIONS_DATABASE_URL`' : ''} is missing.

The example boots createApp with migrations disabled and makes socket-free requests
through @getstrata/bootstrap/testing. It explicitly uses the in-memory array cache, synchronous queue
and log mail. Each app.client() has independent cookies and credentials. withCsrf()
fetches the real token endpoint; cookie authentication uses the real login route.
actingAs({ bearer: token }) mutates that client and uses the application's real guard.
asGuest() clears all its cookies, bearer credential and CSRF token. Always await
app.stop() in finally; no test database, user, migration or listener is created for you.

## Layers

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
This file is the map for this app. Framework guides: [Building apps](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md), [Auth](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md), [Starter](https://github.com/EyK-26/strata/blob/main/docs/STARTER.md), [Integrations](https://github.com/EyK-26/strata/blob/main/docs/INTEGRATIONS.md).

## Application files

- \`src/routes/web.ts\`: browser routes and middleware.
- \`src/routes/api.ts\`: API and integration routes and middleware.
- \`src/http/controllers/\`: named HTTP actions for the selected features.
- \`src/http/requests/\`: application request validation when needed. Account parsers and workflows come from the framework.
- \`src/models/\`: model classes extending \`defineModel(...)\`; register them in \`src/models/register.ts\`.
- \`src/db/migrations/\`: explicit schema changes.
- \`src/bootstrap/createApp.ts\`: application services and the route entry point. Optional \`src/modules/\` packages can add feature composition.

Generated policies deny access by default. For grouped CRUD with make:module, register the model,
review the migration and implement the module policy. Grant the plural resource's list, view,
create, update and delete abilities individually in ${plan.decisions.tenantTable ? 'src/config/auth.ts for the intended workspace role' : 'auth.roleAbilities in src/bootstrap/createApp.ts'}.
The view policy without a record controls the whole list. Test allowed and denied requests
with each supported credential and keep token scopes narrow.

Start a feature with \`bun strata make:model Task\`, \`bun strata make:controller Task\`, and \`bun strata make:request StoreTask\`. Register the model and route explicitly. Use readonly arrow-field actions and constructor injection for dependencies. Include typed request parameters only when needed; reusable controllers receive execution ports in the action. Use \`database.model(Task)\` inside that execution. Models declare fields, \`$fillable\`, and \`$timestamps\`; a normal model does not need a separate table, repository, or record declaration.

${renderIntegrationsReadme(plan)}
## Run it

\`\`\`bash
${next.join('\n')}${
		plan.decisions.rls
			? `
\`\`\`

${firstWorkspace('development')}
\`\`\`bash`
			: ''
	}
bun run dev
\`\`\`

Open http://localhost:3000. Health check: \`GET /health\`. Discover registered commands with \`bun strata help\`; add \`--verbose\` to a failing command to print the full error and its causes. \`dev\` and \`start\` run HTTP only; workers are explicit, separate processes.

${plan.decisions.redisQueue ? 'Redis jobs need `bun run queue:work` in another terminal (requires `REDIS_URL`).\n\n' : 'The synchronous queue handles jobs inline; no Redis queue worker is needed for it.\n\n'}For durable events, add listeners in \`src/outbox/registry.ts\`, apply \`bun run db:migrate\`, then run \`bun run outbox:work\` in another terminal. Apps that do not publish durable events do not need this worker. Durable cache invalidation also needs the outbox worker when explicitly configured. Use the same application environment, database, Redis URL and \`APP_KEY_PREFIX\` for HTTP and its workers. An idle worker is normal; startup output confirms entry into polling, not dependency health. Stop HTTP and workers before resetting the development database.

The starter schema includes \`audit_log\`, with tenant RLS when selected. Write explicit domain events with \`writeAuditEvent\` inside the same selected transaction as the business change. SIEM delivery is opt-in and uses bounded batches through the operations connection for RLS apps. See [audit events and SIEM](https://github.com/EyK-26/strata/blob/main/docs/AUDIT.md) for redaction, cancellation, delivery identifiers and limits.

${renderSupportingToolsReadme(projectName, plan)}${
		plan.decisions.users
			? `
${layers.passkeys ? 'Passkeys require the exact HTTPS browser origin in `APP_URL` (localhost HTTP is supported for development). Password recovery clears saved passkeys. Enrolled MFA still applies. Read the [passkey API and recovery guide](https://github.com/EyK-26/strata/blob/main/docs/PASSKEYS.md).\n\n' : ''}See \`src/config/auth.ts\` for installed guards. Public registration starts ${layers.registration ? 'enabled' : 'disabled'}. Set \`FEATURE_REGISTRATION\` to change it. ${plan.decisions.mfa && plan.decisions.emailVerification ? 'Verify the email address and enroll MFA before using administrator privileges.' : 'Privileged access requires a verified email and MFA. Provide both before enabling administrator access.'}

${accountSetup}

Use \`POST /api/v1/auth/credentials\` with \`{ password }\` to list credentials${plan.decisions.cookie ? ' from a signed-in session with CSRF' : ' with the current API token'}. Send a listed handle in \`revoke\` to remove it.${plan.decisions.rls ? ' The host selects the workspace. Access requires an active membership there.' : ''}

From the app root, use \`bunx create-strata install:scim\` for provisioning${plan.decisions.serverViews ? ', `install:oidc` or `install:saml` for browser sign-in, and `install:api` for external API tokens' : ''}. Review changes and copy required settings from \`.env.example\` with your own secrets. Run \`bun install\` and \`bun run db:migrate\`.

Account emails go through the account services. \`users.email_lookup\` holds what sign-in, email uniqueness${plan.decisions.rls ? ' and the RLS account identifier' : ''} match, so write users with \`services.accounts.emailColumns(email)\` rather than setting \`email\` alone. To encrypt addresses at rest, deploy \`KMS_ENCRYPTION_KEYRING\`, stop the app and its workers, set \`FEATURE_FIELD_ENCRYPTION=true\`, run \`bun strata encryption:rotate\` and start again; the command also re-encrypts data after a key rotation. Read the [field encryption guide](https://github.com/EyK-26/strata/blob/main/docs/ENCRYPTION-ROTATION.md) first.${layers.extras.oidc || layers.extras.oauthGithub || layers.extras.saml ? ' Browser SSO signs in with an address its identity provider verified; when that address belongs to an account whose email was never verified, the SSO user takes the account over and every earlier password, session, token and MFA factor stops working.' : ''}

${
	plan.decisions.initialAdmin
		? `
${plan.decisions.rls ? "After migrating, provision an approved workspace before creating the first administrator. For example, run `INSERT INTO tenant (slug) VALUES ('approved-slug') RETURNING id;` with your chosen slug through your administrative connection. Replace `--tenant 1` below with the returned ID or an existing approved workspace ID. Configure the production host resolver for that workspace.\n\n" : ''}For the first production admin, apply migrations and run \`bun strata auth:provision-admin --email operator@example.test --name "Initial Operator" --password-stdin${plan.decisions.tenantTable ? ' --tenant 1' : ''} < /run/secrets/initial_admin_password\` before admitting traffic. Supply your own private secret-manager-mounted file, not a demo password. Passwords require at least 16 characters and at most 256 UTF-8 bytes. It refuses existing admins/accounts, records a transactional one-time claim, and does not mark email verified or enroll MFA. Additional admins and recovery remain explicit application administration. The command does not migrate or seed automatically.

Sign in with the provisioned email and password at \`POST /api/v1/auth/login\`. First fetch \`GET /api/v1/auth/csrf\`, retain the cookie and send \`X-CSRF-Token\` on writes. ${plan.decisions.cookie ? 'Keep the session cookie. Send a verification message with `POST /api/v1/auth/verification-notification`, open the signed email link and confirm verification. Confirm the password at `POST /api/v1/auth/confirm-password`.' : 'Use the returned bearer token for `POST /api/v1/auth/verification-notification`. POST to the exact signed URL in the email to verify the address.'} Request a secret with \`GET /api/v1/auth/mfa\`, scan its URI in an authenticator and submit ${plan.decisions.cookie ? '`{ secret, code }`' : '`{ password, secret, code }`'} to \`POST /api/v1/auth/mfa\`. Store the recovery codes securely. Enrollment revokes prior credentials. Sign in again with a fresh \`mfa_code\`.
`
		: ''
}${plan.decisions.initialAdmin && plan.decisions.tenantUsers ? 'The first administrator owns the selected workspace. Define named workspace abilities in `workspaceGrants` in `src/config/auth.ts`. A verified owner or administrator with MFA receives `workspace:manage` there. Platform privileges never replace active membership.\n' : ''}

Optional development demo accounts: run \`bun run db:seed:demo\` explicitly after migrations. This command refuses production and staging. It creates these accounts with password \`StrataDemo!ChangeMe\`:

- \`demo@example.com\` (member)
- \`admin@example.test\` (admin)
`
			: `
Header auth is on for local use. Send \`x-authenticated-user-id\` (and optional \`x-authenticated-user-role\`). Production must set \`AUTH_DEV_HEADERS=false\`.
`
	}${
		plan.decisions.htmlCookieAccounts
			? `
Edit the account pages in \`resources/js/Pages/Auth\` and the stylesheet in \`public/assets/site.css\`.

- Welcome: \`/\`
- Sign in: \`/login\`
- Register when enabled: \`/register\`
- Forgot password: \`/forgot-password\`
- Reset password: signed \`/reset-password\`
${layers.extras.emailVerification ? '- Verify email: `/email/verify`\n' : ''}${layers.extras.mfa ? '- MFA challenge: `/login/mfa` and setup: `/account/mfa`\n' : ''}${layers.extras.oauthGithub ? '- GitHub: `/auth/github` (needs `FEATURE_OAUTH=true`). Failures on the callback are JSON, not the login page. Uses PKCE (`S256`): signed state and the code verifier live in the AES-256-GCM encrypted HttpOnly `oauth_pkce` cookie, which binds the state to the browser. The callback requires the matching cookie and clears it.\n' : ''}${layers.extras.oidc ? '- OIDC: `/auth/oidc` (needs `FEATURE_OAUTH=true` plus `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`; otherwise the login link stays hidden and the route is 404). AES-256-GCM encrypted PKCE cookie `oidc_pkce`. One provider is built at boot (`authServices.oidc`), so discovery and JWKS are cached; discovery must declare the configured issuer and token times allow sixty seconds of clock skew. Callback failures are JSON, not the login page.\n' : ''}
The cookie defaults to \`<APP_KEY_PREFIX>_session\`. Forms send CSRF as \`_token\`.

${plan.decisions.saml ? 'SAML start/ACS bind RelayState to a dedicated HttpOnly `saml_state` cookie with `SameSite=None; Secure`. Configure the selected provider and set `FEATURE_SAML=true`; HTTPS is required even in development.\n' : ''}
${plan.decisions.saml || plan.decisions.github || plan.decisions.oidc ? 'Browser state cookies use `__Host-` names in production for issue, verification and clearing. Each provider uses a separate purpose key.\n' : ''}
${plan.decisions.oidc ? 'The PKCE cookie encrypts the bound state, nonce, verifier and ten-minute lifetime.\n' : ''}
`
			: ''
	}${
		plan.decisions.jsonCookieAccounts
			? `
JSON cookie account flows: fetch \`GET /api/v1/auth/csrf\`, retain the cookie and send \`X-CSRF-Token\` on writes (browser clients use credentials). When enabled, register through \`POST /api/v1/auth/register\` (neutral 201), login through \`POST /api/v1/auth/login\` (session cookie), and read \`GET /api/v1/auth/me\`. Reset through \`POST /api/v1/auth/forgot-password\` then signed \`POST /api/v1/auth/reset-password\` with \`{ password }\`. Signed account links require POST because opening the URL with GET does not consume a token.
${layers.extras.emailVerification ? 'Verify through signed `POST /api/v1/auth/verify-email`; authenticated unverified owners resend through `POST /api/v1/auth/verification-notification`.\n' : ''}${layers.extras.mfa ? 'MFA setup: `GET /api/v1/auth/mfa`, confirm the current password through `POST /api/v1/auth/confirm-password`, then submit `{ secret, code }` to `POST /api/v1/auth/mfa`. Store the returned recovery codes safely; enrollment revokes credentials. Login again with `{ email, password, mfa_code }` using a TOTP or one-use recovery code. Missing code returns JSON 401 `mfa_required`.\n' : ''}
The JSON endpoints return private, non-cacheable responses. Submit signed JSON reset links to the original path and query with CSRF.
`
			: ''
	}${
		plan.decisions.token
			? `
Opaque token login: \`POST ${plan.decisions.tokenLoginPath}\` with \`{ "email", "password" }\`. Optional fields include \`token_name\`, \`abilities\` and \`mfa_code\`. Omitted abilities grant identity only. Register when enabled with \`POST /api/v1/auth/register\`. Forgot/reset: \`POST /api/v1/auth/forgot-password\` and signed \`POST /api/v1/auth/reset-password\`. Send \`Authorization: Bearer <token>\` after login.${plan.decisions.mfa && !plan.decisions.cookie ? ' Request setup with `GET /api/v1/auth/mfa`, then send `{ password, secret, code }` to `POST /api/v1/auth/mfa`. Save the recovery codes and sign in again.' : ''}
`
			: ''
	}${
		plan.decisions.jwt
			? `
JWT mint: \`POST /api/auth/token\` with email and password. Short-lived. Do not use JWT as an HTML cookie session.
`
			: ''
	}${
		layers.extras.metrics
			? `
Prometheus scrape: \`GET /metrics\` with \`Authorization: Bearer <METRICS_TOKEN>\`. The token is required in every environment whenever \`METRICS_TOKEN\` is set, and the generated \`.env\` sets one, so local requests without it get 404. Production refuses every scrape when \`METRICS_TOKEN\` is unset.

Metrics default to HTTP-only. In \`src/bootstrap/server.ts\`, pass explicit \`runtimeMetrics\` options to \`bootstrapApp\`:

\`\`\`ts
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error("REDIS_URL is required for queue observations");
const { routes, config, context } = await bootstrapApp({
  runtimeMetrics: {
    // Match the deployed Redis queue transport; this does not convert queues.
    queue: { redisUrl, timeoutMs: 1000 },
    // Enable after explicitly installing the corresponding schema.
    // outbox: { sampleLimit: 500, timeoutMs: 1000 },
    // failedJobs: { sampleLimit: 500, timeoutMs: 1000 },
  },
});
\`\`\`

The generated provider drains owned SQL collectors through \`context.drain()\` before database closure, including workers and startup-failure cleanup. Keep the generated HTTP admission/drain and provider lifecycle order. Observation factories never migrate, seed, start a worker, or enable durable delivery. Missing schemas/unsupported SQL dialects produce collector failures on scrape; Dialect-specific collector schema/index and interruption requirements still apply. Tracing and selected-transaction acquisition collectors can be injected as borrowed options; their existing owners retain lifecycle/instrumentation responsibility. Shared queue/outbox/failed-job gauges use a designated target or max across replicas; never sum them. See the framework runtime metrics guide for semantics and operational qualification.
`
			: ''
	}${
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
## Database

The app uses the database named in \`DATABASE_URL\` and creates it on first migrate when the connection user may. Set \`APP_DATABASE_URL\` only when migrations and the app should target a different database than \`DATABASE_URL\`.${
		usesComposePostgres(plan)
			? ` \`.env.example\` points \`DATABASE_URL\` at \`${GENERATED_POSTGRES_APP_ROLE}\` (\`NOSUPERUSER\` \`NOBYPASSRLS\`), including \`--no-docker\`. \`db/ensure-postgres-app-role.sql\` is repeatable on an existing volume; Compose init still runs on first empty volume. The \`postgres\` superuser is for CREATE ROLE / GRANT / migrate and Adminer.`
			: ''
	}

${renderOpenApiReadme()}
## Migration status

Run \`bun run src/db/status.ts\` to inspect existing migration history. Status does not initialize missing history or repair runtime grants; missing history/read access fails with the database error. Initialize a new database with the explicit migrate command first. Migrate, fresh and rollback remain administrative mutations. Fresh refuses production and staging; outside \`local\`, \`development\` and \`test\`, a rollback runs only with \`--force\` (\`bun strata migrate:rollback --force\` or \`bun run src/db/rollback.ts --force\`). Status needs only CONNECT, schema USAGE and SELECT on framework_migrations through its configured migration connection; it does not need schema CREATE or grant authority. The generated status call opts out of the migration helper's privilege repair, while mutation callers retain that repair. Package upgrades do not rewrite these generated application files.

## Deploy

Bun >=${SUPPORTED_BUN_VERSION} is required. The generated \`.bun-version\` and Docker stages pin Bun ${SUPPORTED_BUN_VERSION}. The Bun types (\`@types/bun\` and the \`bun-types\` override) are pinned to \`~${SUPPORTED_BUN_VERSION}\`, the same minor line. Upgrade these pins deliberately and rerun checks before deployment. Refresh and commit the project lockfile when upgrading. Updating framework packages does not rewrite an existing app Dockerfile, runtime pin or manifest.

\`Dockerfile\` builds a production image from the committed \`bun.lock\` (run \`bun install\` once and commit the lockfile).

\`\`\`bash
docker build -t ${dockerImageName(projectName)} .
docker run --rm --stop-timeout 35 -p 3000:3000 --env-file .env.production ${dockerImageName(projectName)}
\`\`\`

Choose a container stop timeout longer than the application’s \`SHUTDOWN_TIMEOUT_MS\` (default 30000 ms). The example allows 35 seconds. If you deploy the app or a worker with Compose, use \`stop_grace_period\` for the same budget.

Migrations are a deploy step, not a boot step: run \`docker run --rm --env-file .env.production ${dockerImageName(projectName)} bun run db:migrate\` before the new version takes traffic. Migrations and resets do not seed by default. Demo seeding is an explicit development command, \`bun run db:seed:demo\`, and refuses production/staging. Existing demo accounts must be disabled or have their credentials and sessions/tokens rotated before deployment.
The image sets \`APP_ENV=production\` and \`AUTH_DEV_HEADERS=false\`; everything else in the Production list below comes from your environment (the \`.env.production\` file above is one way).

## Production

\`createApp\` calls \`assertProductionSecrets()\` unless \`APP_ENV\` is \`local\`, \`development\`, \`dev\`, \`test\`, \`testing\` or \`ci\`. An unset \`APP_ENV\` counts as production unless \`NODE_ENV\` is \`development\` or \`test\`, and \`NODE_ENV=production\` always does. That check fails closed, so read this before your first production boot.

- Give production its own secrets, for example from \`openssl rand -base64 48\` (generate two independent 32-byte keys for \`KMS_ENCRYPTION_KEYRING\`; see the framework encryption rotation guide). The guard rejects the \`change-me\` placeholders in \`.env.example\`, published encryption/lookup keys, and signing secrets shorter than 32 characters.
- Set \`MAIL_DRIVER=smtp\` and the SMTP settings. Production boot rejects any other driver; \`log\` redacts signed links and does not deliver messages. Keep \`MAIL_DRIVER=log\` with \`MAIL_ALLOW_LOG_IN_PRODUCTION=true\` only when the app sends no mail or sends it through an injected Mailer.
- Set \`DATABASE_URL\` to the existing application database using its restricted runtime login. \`APP_DATABASE_URL\`, when set, selects the runtime URL instead. Keep migration/provisioning administrator credentials in the separate deploy command.\n- Set \`APP_URL\` to the public origin (for example \`https://app.example.com\`). Signed links and redirects are built from it; localhost is rejected. Browser forms are accepted from this origin in production, including behind a TLS-terminating proxy. Set \`CSRF_TARGET_ORIGIN\` to the same origin only to also refuse requests whose \`Host\` is not this public host; leave it unset when the app serves several hostnames.
- Set \`AUTH_DEV_HEADERS=false\`.
- Routes declared with \`kernel.route(handler, { auth: "public-read" })\` follow \`FEATURE_PUBLIC_READS\`. The generated \`false\` default requires login; \`true\` permits anonymous reads. With tenancy enabled, production guests require an application-approved host resolver bound to \`CORE_PUBLIC_TENANCY_TOKEN\`; unknown hosts fail closed. Keep \`TENANT_DEV_HEADERS=false\` in production. See the framework TENANCY guide for proxy trust and rollout.
- Add explicitly approved application headers with \`CORS_ADDITIONAL_ALLOWED_HEADERS=Idempotency-Key,X-Correlation-Id\`; this extends the defaults, validates header names and never reflects requested headers. OpenAPI metadata does not grant CORS access.
- Cross-origin browser calls are off in production until you set \`CORS_ALLOWED_ORIGINS\` to explicit origins. A \`*\` entry is rejected. Non-browser clients are unaffected.
- Behind a reverse proxy or load balancer, set \`TRUSTED_PROXIES\` to its addresses or CIDR ranges (or \`TRUSTED_PROXY_HOPS\` to the number of proxies) so throttles, logs and session records see the client address instead of the proxy. \`X-Forwarded-For\` is read from the right and stops at the first address that is not a trusted proxy. Use hop mode only when the app is reachable through those proxies alone. \`X-Forwarded-Host\` is believed only with \`TRUST_FORWARDED_HOST=true\`, from a listed proxy that overwrites the header.
${plan.decisions.dedicatedSigningSecret ? '- Set `SIGNED_URL_SECRET` to 32+ characters.\n' : ''}${plan.decisions.sessionSecret ? '- Set `SESSION_SECRET` to 32+ characters.\n' : '- Set `CSRF_SECRET` to 32+ characters, including with headers auth. API-only apps do not require `SESSION_SECRET` or browser flash secrets.\n'}- Set \`TOKEN_HASH_PEPPER\` to 32+ characters. It keys password reset and verification tokens, MFA recovery codes and API tokens.
${plan.decisions.token ? '- Set `API_TOKEN_DEFAULT_EXPIRY_DAYS` to a positive number (the selected example uses 30).\n' : ''}${plan.decisions.jwt ? '- Set `JWT_SECRET` to 32+ characters. It never falls back to `SESSION_SECRET`.\n' : ''}${layers.extras.scim ? '- Set `SCIM_BEARER_TOKEN`.\n' : ''}${layers.extras.metrics ? '- Set `METRICS_TOKEN`.\n' : ''}${layers.extras.oauthGithub ? '- Set `OAUTH_STATE_SECRET` and `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`.\n' : ''}${layers.extras.oidc ? '- Set `OAUTH_STATE_SECRET`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`. Loopback issuers work outside production; set `OIDC_ALLOW_PRIVATE=true` for other private IdPs.\n' : ''}${layers.extras.billing ? '- Set `STRIPE_WEBHOOK_SECRET` when `FEATURE_BILLING=true`.\n' : ''}${
		plan.decisions.rls
			? `- \`DATABASE_URL\` must be a \`NOBYPASSRLS\` role, not the \`postgres\` superuser. Generated apps create \`${GENERATED_POSTGRES_APP_ROLE}\` via \`db/ensure-postgres-app-role.sql\` (and Compose init on first empty volume). \`MIGRATION_DATABASE_URL\` and an explicit non-development \`STRATA_APP_PASSWORD\` belong only to the migrate/provisioning process. HTTP/workers connect to the existing role without admin credentials or role/password writes. Production boot rejects username \`postgres\` or \`root\`, then inspects \`pg_roles\` for \`rolsuper\` / \`rolbypassrls\`.
- Set \`OPERATIONS_DATABASE_URL\` for a different, non-superuser \`BYPASSRLS\` login on the same host, port and database as the selected runtime URL (\`APP_DATABASE_URL\` when supplied, otherwise \`DATABASE_URL\`). HTTP, worker and command boots require it for owned system work; ordinary requests keep the restricted runtime identity. The runtime role must not be able to assume the operations role. Provision roles and table/sequence grants before boot, and keep these credentials private. See the framework [PostgreSQL provisioning guide](https://github.com/EyK-26/strata/blob/main/docs/POSTGRES-PROVISIONING.md).
- Row-level security does not apply to foreign keys, owner-rights views or \`SECURITY DEFINER\` functions. Reference a tenant-owned table with a tenant-scoped key (\`table.foreignId("task_id").constrainedToTenant("tasks")\`, which needs \`UNIQUE (tenant_id, id)\` on the parent), create views \`WITH (security_invoker = true)\`, and keep \`SECURITY DEFINER\` functions away from tenant tables. \`bun run db:migrate\` fails while the runtime role can reach a \`tenant_id\` table or view that RLS does not isolate; list a deliberately shared one in \`RLS_UNISOLATED_TABLES\`. See [tenancy and row-level security](https://github.com/EyK-26/strata/blob/main/docs/TENANCY.md).
`
			: ''
	}
Development, test and production boots leave the schema unchanged by default. Run \`bun run db:migrate\` before starting the server or use \`bun strata dev --migrate\` for local development. Run migrations separately during deployment. \`GET /health\` is 200 when the starter schema migration is recorded in \`framework_migrations\` and configured dependencies are available; it returns only \`ok\` or \`degraded\` without authentication or tenant selection, and 503 when a dependency or schema check fails. Use it for readiness, not process liveness. Redis jobs need a worker: \`bun run queue:work\` (requires \`REDIS_URL\`).
`;
}

export { renderApiDocs, renderReadme };
