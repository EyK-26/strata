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

const GUIDES = 'https://github.com/EyK-26/strata/blob/main/docs';

/** The first feature test an author reads, in the README and in AGENTS.md. */
export const FEATURE_TEST_EXAMPLE = `import { test } from "bun:test";
import { useApplication } from "@getstrata/bootstrap/testing";

const app = useApplication();

test("an administrator creates a project", async () => {
  const admin = await app.user({ role: "admin" });

  (await app.post("api.projects.store", { name: "Roof" })).assertUnauthorized();

  const client = app.actingAs(admin);

  (await client.post("api.projects.store", {}))
    .assertInvalid("name")
    .assertJsonPath("code", "validation_failed");
  (await client.post("api.projects.store", { name: "Roof" }))
    .assertCreated()
    .assertJson({ name: "Roof" });
  await app.assertDatabaseHas("projects", { name: "Roof" });
});
`;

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
		'| `POST` | `/api/v1/auth/register` | With `registration: true` in `src/config/auth.ts`, returns neutral `{ ok: true }` (201); 404 otherwise. Sign in separately. |',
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
			"| `POST` | `/billing/webhooks/stripe` | Declares `csrf: 'exempt'` and verifies the Stripe signature before it resolves the linked workspace and applies subscription events once. Map Stripe prices to plans with `billing: { onEvent }` in `src/app.ts`. |",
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
			'| `GET` | `/auth/github` | Redirects to GitHub. |',
			'| `GET` | `/auth/github/callback` | Exchanges the code, JIT user, MFA gate, cookie session. |',
		);
	}

	if (plan.decisions.oidc) {
		rows.push(
			'| `GET` | `/auth/oidc` | OIDC `createAuthorization()` plus `oidc_pkce` cookie. |',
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

${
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

For a complete CRUD API, run \`bun strata make:resource Product --crud\`. The generated module registers the model, policy and routes at boot and grants members its token abilities (\`products:list\`, \`:view\`, \`:create\`, \`:update\`, \`:delete\`). Review the migration. The policy allows ${plan.decisions.rls ? 'the administrators of the workspace' : 'administrators'} and refuses everyone else; change it to decide who else may act. Include the latest detail response's \`ETag\` as \`If-Match\` when updating or deleting a record.

Declare the columns with \`--fields="name:string,price:decimal,shop:belongsTo"\`. After a migration changes a table, \`bun strata model:check\` reports what differs and \`bun strata model:sync Product\` rewrites the model's fields and prints the lines that expose each new column.

For individual files, use the commands below. Declare each route and its access rules in ${plan.decisions.serverViews ? '`src/routes/api.ts` or `src/routes/web.ts`' : '`src/routes/api.ts`'} with \`defineRoutes\`. A controller is built once from the application's services, and each action receives the request context.

\`\`\`sh
bun strata make:model Product -mfs
bun strata make:controller ProductController --resource --model=Product
bun strata make:policy ProductPolicy
bun strata make:test ProductTest
\`\`\`

Review the model, fillable fields and migration. Add your policy to \`src/policies\` and run \`bun run db:migrate\`. Declare its routes with \`resource("/products", ProductController, { model: Product })\`, which checks your policy before each action. The [generator guide](https://github.com/EyK-26/strata/blob/main/docs/GENERATORS.md) covers the bindings, authorization and conditional writes.

Optional modules in \`src/modules/\` compose features from the same route declarations.

## Docs

- [Building apps](https://github.com/EyK-26/strata/blob/main/docs/BUILDING-APPS.md)
- [Auth choices](https://github.com/EyK-26/strata/blob/main/docs/AUTH.md)
- [Databases](https://github.com/EyK-26/strata/blob/main/docs/DATABASE.md)
`;
}

function renderIntegrationsReadme(plan: StarterFeaturePlan): string {
	const { extras } = plan.layers;

	const lines = [
		extras.oauthGithub
			? '- GitHub sign-in (`/auth/github`): set `OAUTH_STATE_SECRET`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.'
			: null,
		extras.oidc
			? '- OIDC sign-in (`/auth/oidc`): set `OAUTH_STATE_SECRET`, `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. Loopback issuers work outside production; set `OIDC_ALLOW_PRIVATE=true` for other private IdPs.'
			: null,
		plan.decisions.saml
			? '- SAML sign-in (`/auth/saml`, metadata at `/auth/saml/metadata`): set `OAUTH_STATE_SECRET` and the `SAML_*` settings. Use HTTPS outside loopback.'
			: null,
		extras.scim
			? '- SCIM provisioning at `/scim/v2`: set `SCIM_TENANT_TOKENS` or `SCIM_BEARER_TOKEN`.'
			: null,
		extras.billing
			? '- Stripe billing: set `STRIPE_WEBHOOK_SECRET` and send subscription events to `POST /billing/webhooks/stripe`. The framework verifies the Stripe signature before it resolves the linked workspace. Map prices to plans with `billing: { onEvent }` in `src/app.ts`.'
			: null,
		extras.webhooks
			? '- Outbound webhooks at `/api/v1/webhooks`: publish `webhook.publish` with `{ event, data }` in your business transaction and run `bun run outbox:work`.'
			: null,
		extras.metrics
			? '- `GET /metrics` needs `Authorization: Bearer <METRICS_TOKEN>`. The token is required in every environment whenever `METRICS_TOKEN` is set, and the generated `.env` sets one; production refuses every scrape without it.'
			: null,
	].filter((line): line is string => line !== null);

	return lines.length === 0
		? ''
		: `## Integrations

${lines.join('\n')}

See the [integrations guide](${GUIDES}/INTEGRATIONS.md).
`;
}

/** The first production administrator, then what a local one needs. */
function renderFirstAdmin({ decisions }: StarterFeaturePlan): string {
	if (!decisions.initialAdmin) {
		return 'Privileged access requires a verified email and MFA. Provide both before enabling administrator access.';
	}

	const tenant = decisions.tenantTable ? ' --tenant 1' : '';

	return `Create the first administrator after migrating, with a password from a private file (16 characters or more):

\`\`\`sh
${decisions.rls ? 'bun strata workspace:create approved-slug   # prints the workspace ID for --tenant\n' : ''}bun strata auth:provision-admin --email operator@example.test --name "Initial Operator" --password-stdin${tenant} < /run/secrets/initial_admin_password
\`\`\`

Administrators verify their email and enroll MFA before using privileges. On a disposable local database, add \`--local-mfa\` to do both at once.`;
}

function renderAccountsReadme(plan: StarterFeaturePlan): string {
	const { layers, decisions } = plan;

	const login = decisions.cookie
		? 'JSON clients fetch `GET /api/v1/auth/csrf`, keep the cookie and send the token as `X-CSRF-Token`; refresh it after sign-in and sign-out.'
		: '';

	const token = decisions.token
		? `Token sign-in is \`POST ${decisions.tokenLoginPath}\` with \`{ "email", "password" }\`; send \`Authorization: Bearer <token>\`. Omitted \`abilities\` grant identity only.`
		: '';

	const pages = decisions.htmlCookieAccounts
		? 'The account pages are in `resources/js/pages/auth`: `/login`, `/register`, `/forgot-password`, `/login/mfa` and `/account/mfa`.'
		: '';

	return `## Accounts and sign-in

\`src/config/auth.ts\` selects what the framework serves. Public registration is ${layers.registration ? 'on' : 'off'}. ${[pages, login, token].filter(Boolean).join(' ')}${layers.passkeys ? ' Passkeys need the exact browser origin in `APP_URL`.' : ''}${decisions.tenantUsers ? ' Workspace owners and administrators hold `workspace:manage` and invite members by email. Add abilities to workspace roles with `workspaceGrants`.' : ''}

${renderFirstAdmin(plan)}

Run \`bun run db:seed\` to create the local member \`demo@example.com\` with password \`StrataDemo!ChangeMe\`. \`MAIL_DRIVER=log\` redacts signed links: to test verification and password reset locally, run Mailpit and set \`MAIL_DRIVER=smtp\`, \`MAIL_HOST=127.0.0.1\`, \`MAIL_PORT=1025\`, \`MAIL_FROM=noreply@example.test\`, \`MAIL_SECURE=false\` and \`MAIL_ALLOW_INSECURE_LOCAL=true\`.

${renderInstallers(plan)}

${decisions.apiDocs ? "See the [API guide](docs/API.md) for this app's account routes. " : ''}The [authentication guide](${GUIDES}/AUTH.md) covers the account routes, credentials, MFA and encrypted email.
`;
}

function renderProductionReadme(projectName: string, plan: StarterFeaturePlan): string {
	const { decisions, layers } = plan;

	const image = dockerImageName(projectName);

	const secrets = [
		'`TOKEN_HASH_PEPPER`',
		...(decisions.sessionSecret ? ['`SESSION_SECRET`'] : []),
		...(decisions.dedicatedSigningSecret ? ['`SIGNED_URL_SECRET`'] : []),
		...(layers.extras.metrics ? ['`METRICS_TOKEN`'] : []),
	];

	const tenancy = decisions.rls
		? `
- \`DATABASE_URL\` is a \`NOBYPASSRLS\` role (\`${GENERATED_POSTGRES_APP_ROLE}\`, from \`db/ensure-postgres-app-role.sql\`), and \`OPERATIONS_DATABASE_URL\` a separate non-superuser \`BYPASSRLS\` login to the same database.
- Guest pages run in workspace 1 on the \`APP_URL\` host; a guest request for any other hostname answers 403. Map more hostnames with \`tenants.publicHost\` in \`src/app.ts\`.
- Reference tenant-owned tables with tenant-scoped keys, and declare shared tables in \`src/db/runtimeGrants.ts\`. See [tenancy](${GUIDES}/TENANCY.md).`
		: '';

	return `## Deploy

\`Dockerfile\` builds a production image from the committed \`bun.lock\`:

\`\`\`sh
docker build -t ${image} .
docker run --rm --env-file .env.production --env-file .env.migrate ${image} bun ./node_modules/.bin/strata migrate
docker run --rm --stop-timeout 35 -p 3000:3000 --env-file .env.production ${image}
\`\`\`
${
	usesComposePostgres(plan)
		? `
With the local Compose services: \`docker compose --profile prod run --rm migrate\`, then \`docker compose --profile prod up -d app${decisions.redisQueue ? ' queue' : ''}\`. \`DATABASE_URL\` uses \`${GENERATED_POSTGRES_APP_ROLE}\`; repair roles on an existing volume with \`docker compose exec -T postgres psql -U postgres -d ${appDatabaseName(projectName)} < db/ensure-postgres-app-role.sql\`.
`
		: ''
}
Workers run from the same image: ${decisions.redisQueue ? '`strata queue:work` and ' : ''}\`strata outbox:work\` for durable listeners. Configure HTTP readiness on \`/ready\` and HTTP liveness on \`/live\`; \`GET /ready\` and \`GET /health\` return 503 until all migrations in the deployed code are recorded with their current checksums. Worker containers have no HTTP probe by default. Choose a stop timeout longer than \`SHUTDOWN_TIMEOUT_MS\`.${plan.services.docker.includes('redis') ? ' Set `REDIS_PASSWORD` on the Compose service and use it in `REDIS_URL`.' : decisions.redis ? ' Supply `REDIS_URL` for an external Redis server reachable from the containers.' : ''} Behind a TLS-intercepting proxy, build with \`--secret id=proxy_ca,src=/path/to/proxy-ca.pem\`.

## Production

Run \`APP_ENV=production bun strata secrets:check\` with the deployment environment first. An unset \`APP_ENV\` counts as production.

- Set \`APP_URL\` to the public origin. ${decisions.sessionSecret ? 'Browser forms are accepted from this origin in production, including behind a TLS-terminating proxy. ' : ''}Set \`APP_KEY_PREFIX\` to a unique value when sharing Redis.
- Set ${secrets.join(', ')} and \`KMS_ENCRYPTION_KEYRING\` where used, each 32 characters or more; \`change-me\` values are refused.
- Set \`DATABASE_URL\`, \`QUEUE_DRIVER\`, \`CACHE_DRIVER\` and \`STORAGE_DRIVER\`; the image carries none of \`.env\`.
- Set \`MAIL_DRIVER=smtp\` and the SMTP settings.${decisions.token ? '\n- Set `API_TOKEN_DEFAULT_EXPIRY_DAYS`, the lifetime of API tokens in days.' : ''}
- \`APP_DATABASE_URL\`, when set, is the runtime URL instead of \`DATABASE_URL\`.
- Keep migration credentials (\`MIGRATION_DATABASE_URL\`) out of the HTTP and worker environment.
- Set \`CORS_ALLOWED_ORIGINS\` for cross-origin browsers and \`TRUSTED_PROXIES\` behind a proxy.
- Keep \`AUTH_DEV_HEADERS=false\` and \`TENANT_DEV_HEADERS=false\`.
- Routes declared with \`auth: "public-read"\` follow \`FEATURE_PUBLIC_READS\`; the \`false\` default requires login.${tenancy}

Bun >=${SUPPORTED_BUN_VERSION} is required, as is PostgreSQL ${MINIMUM_POSTGRES_MAJOR} or newer and, whenever \`REDIS_URL\` is set, Redis ${GENERATED_REDIS_MINIMUM} or newer (boot refuses an older server); later patch, minor and major releases of each are accepted. See [production](${GUIDES}/PRODUCTION.md) and [provisioning](${GUIDES}/POSTGRES-PROVISIONING.md).
`;
}

function renderReadme(projectName: string, plan: StarterFeaturePlan): string {
	const { layers, decisions } = plan;

	const docker = renderDockerCompose(projectName, plan);

	const next = [`cd ${projectName}`, 'bun install', 'bun strata env:init'];

	if (docker) {
		next.push(decisions.composeUpCommand);
	}

	next.push('bun run db:migrate', 'bun run dev');

	const extras = [
		...Object.entries(layers.extras)
			.filter(([, on]) => on)
			.map(([key]) => key),
		...(layers.registration ? ['registration'] : []),
		...(layers.passkeys ? ['passkeys'] : []),
		...(decisions.cookie && decisions.token ? ['api-tokens'] : []),
	];

	const dockerServices = plan.services.docker;

	const dockerLabel =
		dockerServices.length > 0 ? dockerServices.join(', ') : 'off (local installs)';

	return `# ${projectName}

Strata app generated by \`create-strata\` ${STARTER_VERSION}. AI coding agents: read [AGENTS.md](AGENTS.md).

## Run it

${docker ? `It needs PostgreSQL, which \`${decisions.composeUpCommand}\` starts.` : 'It needs a running PostgreSQL server: after `env:init`, point `DATABASE_URL` in `.env` at it.'}

\`\`\`sh
${next.join('\n')}
\`\`\`

${decisions.serverViews ? 'Open http://localhost:3000.' : 'Check the API at http://localhost:3000/ready.'} The local server listens on 127.0.0.1 only; set \`HOST=0.0.0.0\` to open it to other machines. ${decisions.rls ? 'On an empty local database, `db:migrate` creates the default workspace (ID 1). It does not create accounts. ' : ''}\`env:init\` creates a private \`.env\` from \`.env.example\`; keep it out of version control.

${renderSupportingToolsReadme(projectName, plan)}
## A first resource

\`\`\`sh
bun strata make:resource Product --crud --fields="name:string,price:decimal"
bun strata migrate
bun strata route:list --path=products
\`\`\`

This writes a model, migration, validated controller, resource presenter and policy. The policy allows ${decisions.rls ? 'the administrators of the workspace' : 'administrators'} only until you change it. In your own code:

\`\`\`ts
import { DB } from "@getstrata/core/database/model";
import { Product } from "./models/Product.ts";

const products = await Product.where({ name: "Notebook" }).get();
await DB.transaction(() => Product.create({ name: "Notebook" }));
\`\`\`
${decisions.rls ? '\nBusiness routes run in the workspace transaction. In commands, select it with `withWorkspace`. Keep `tenant_id` out of request validation and fillable fields.\n' : ''}
After a migration changes a table, \`bun strata model:check\` reports what differs and \`bun strata model:sync Product\` rewrites the model's fields.

## Layout

- ${decisions.serverViews ? '`src/routes/web.ts`, `src/routes/api.ts`' : '`src/routes/api.ts`'}: your routes.
- \`src/http/\`: controllers and request validation.
- \`src/models/\` and \`src/policies/\`: models and access rules, registered because they are there.
- \`src/db/migrations/\`: schema changes, applied in file-name order (\`db:fresh\` resets development).
- \`src/config/auth.ts\`: accounts and sign-in.
- \`src/app.ts\`: the application definition.
${decisions.serverViews ? '- `resources/js/`: React pages rendered on the server, in `pages/` (such as `resources/js/pages/home.tsx`), with `layout.tsx` around them. A page runs in the browser only when it exports `hydrate = true`.\n' : ''}
\`dev\` and \`start\` run HTTP only. ${decisions.redisQueue ? 'Redis jobs need `bun run queue:work` in another terminal (requires `REDIS_URL`). ' : ''}Durable events need \`bun run outbox:work\`; apps that publish no durable events do not need it. Schedule tasks in \`src/schedule.ts\` and run \`bun strata schedule:run\` every minute. \`bun strata help\` lists commands and \`bun strata doctor\` checks your services.

${renderAccountsReadme(plan)}
${renderIntegrationsReadme(plan)}
## Test

\`\`\`sh
bun run db:migrate:test
bun test
\`\`\`

A feature test talks HTTP to the application, for example after \`make:resource Project --crud\`:

\`\`\`ts
${FEATURE_TEST_EXAMPLE}\`\`\`

\`bun test\` reads \`TEST_DATABASE_URL\`${decisions.rls ? ' and `TEST_OPERATIONS_DATABASE_URL`' : ''} from \`.env\`: a separate database, never the development one; \`bun run db:fresh:test\` resets it.${decisions.rls ? ' The migration creates workspace 1 on an empty test database.' : ''}${decisions.redis ? ' Set `TEST_REDIS_URL` to a disposable Redis server, which the tests of the Redis drivers need.' : ''}${layers.ci === 'github' ? ' `.github/workflows/ci.yml` runs the same steps on every push to main and every pull request.' : ''} See [testing](${GUIDES}/TESTING.md).

## OpenAPI

\`bun strata openapi:generate\` writes the contract and \`bun strata openapi:check\` verifies it in CI; add \`--sdk\` for a typed client. See [HTTP](${GUIDES}/NATIVE-HTTP.md).

${renderProductionReadme(projectName, plan)}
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
Framework guides: [Building apps](${GUIDES}/BUILDING-APPS.md), [Auth](${GUIDES}/AUTH.md), [Generators](${GUIDES}/GENERATORS.md), [Integrations](${GUIDES}/INTEGRATIONS.md), [Starter](${GUIDES}/STARTER.md).
`;
}

/** Capabilities this app lacks, which the CLI switches on. */
function renderInstallers(plan: StarterFeaturePlan): string {
	const browser = plan.decisions.serverViews;

	const missing = [
		...(plan.layers.extras.scim ? [] : ['`scim`']),
		...(browser && !plan.decisions.github ? ['`github`'] : []),
		...(browser && !plan.decisions.oidc ? ['`oidc`'] : []),
		...(browser && !plan.decisions.saml ? ['`saml`'] : []),
		...(browser && plan.layers.auth === 'cookie' ? ['`api-tokens`'] : []),
		...(plan.layers.passkeys ? [] : ['`passkeys`']),
		...(plan.layers.extras.billing ? [] : ['`billing`']),
		...(plan.layers.extras.webhooks ? [] : ['`webhooks`']),
	];

	return missing.length === 0
		? ''
		: `Add a capability later with \`bun strata install <name>\`: ${missing.join(', ')}. It adds the package, settings and tables the capability needs, sets its flag in \`src/config/auth.ts\` (\`src/app.ts\` for billing and webhooks) and prints what is left to do.`;
}

export { GENERATED_REDIS_MINIMUM, renderApiDocs, renderReadme };
