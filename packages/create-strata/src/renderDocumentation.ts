import { MINIMUM_POSTGRES_MAJOR } from '#core/workspace/enableWorkspaceRls';

import { SUPPORTED_BUN_VERSION } from './bunRuntime.ts';
import {
	appDatabaseName,
	GENERATED_POSTGRES_APP_ROLE,
	operationsRoleName,
} from './databaseDefaults.ts';
import { authLabel, type Decisions, selectedExtras, type Service } from './decisions.ts';
import { COMPOSE_UP, dockerImageName } from './renderDocker.ts';
import { STARTER_VERSION } from './version.ts';

/** The oldest Redis a Strata app boots against (`MINIMUM_REDIS_VERSION` in the bootstrap). */
const GENERATED_REDIS_MINIMUM = '8.12';

const GUIDES = 'https://github.com/EyK-26/strata/blob/main/docs';

/** The first feature test an author reads, in the README. */
const FEATURE_TEST_EXAMPLE = `import { test } from "bun:test";
import { useApplication } from "@getstrata/framework/testing";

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

function renderIntegrationsReadme(decisions: Decisions): string {
	const { extras } = decisions;

	const lines = [
		extras.github
			? '- GitHub sign-in (`/auth/github`): set `OAUTH_STATE_SECRET`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.'
			: null,
		extras.oidc
			? '- OIDC sign-in (`/auth/oidc`): set `OAUTH_STATE_SECRET`, `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. Loopback issuers work outside production; set `OIDC_ALLOW_PRIVATE=true` for other private IdPs.'
			: null,
		extras.saml
			? '- SAML sign-in (`/auth/saml`, metadata at `/auth/saml/metadata`): set `OAUTH_STATE_SECRET` and the `SAML_*` settings. Use HTTPS outside loopback.'
			: null,
		extras.scim
			? `- SCIM provisioning at \`/scim/v2\`: set \`SCIM_BEARER_TOKEN\`${decisions.workspaces ? ', and `SCIM_WORKSPACE_TOKENS` for other workspaces' : ''}.`
			: null,
		extras.billing
			? '- Stripe billing: set `STRIPE_WEBHOOK_SECRET` and send subscription events to `POST /billing/webhooks/stripe`. Link each customer with `services.billing.linkCustomer`, name the plan of each price with `billing: { plans }` in `src/app.ts`, and gate features with `services.billing.subscription()`.'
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

See the [guides](${GUIDES}/README.md) on single sign-on, SCIM, billing, webhooks and metrics.
`;
}

/** The first production administrator, then what a local one needs. */
function renderFirstAdmin({ workspaces }: Decisions): string {
	const workspace = workspaces ? ' --workspace 1' : '';

	return `Create the first administrator after migrating, with a password from a private file (16 characters or more):

\`\`\`sh
${workspaces ? 'bun strata workspace:create approved-slug   # prints the workspace ID for --workspace\n' : ''}bun strata auth:provision-admin --email operator@example.test --name "Initial Operator" --password-stdin${workspace} < /run/secrets/initial_admin_password
\`\`\`

Administrators verify their email and enroll MFA before using privileges. On a disposable local database, add \`--local-mfa\` to do both at once.`;
}

function renderAccountsReadme(decisions: Decisions): string {
	const { cookie, token: bearer, workspaces, extras } = decisions;

	const login = cookie
		? 'JSON clients fetch `GET /api/v1/auth/csrf`, keep the cookie and send the token as `X-CSRF-Token`; refresh it after sign-in and sign-out.'
		: '';

	const token = bearer
		? `Token sign-in is \`POST ${cookie ? '/api/v1/auth/tokens' : '/api/v1/auth/login'}\` with \`{ "email", "password" }\`; send \`Authorization: Bearer <token>\`. Omitted \`abilities\` grant identity only.`
		: '';

	const pages = cookie
		? `The account pages are in \`resources/js/pages/auth\`: \`/login\`, \`/register\`, \`/forgot-password\`, \`/login/mfa\`, \`/account\` and \`/account/mfa\`.${workspaces ? ' Invitation mails link to `/invitation`, and owners and administrators manage members on `/members`.' : ''}`
		: '';

	return `## Accounts and sign-in

\`src/config/auth.ts\` selects what the framework serves. Public registration is ${extras.registration ? 'on' : workspaces ? 'off; an invitation link still registers its address' : 'off'}. ${[pages, login, token].filter(Boolean).join(' ')}${extras.passkeys ? ' Passkeys need the exact browser origin in `APP_URL`.' : ''}${workspaces ? ' Workspace owners and administrators hold `workspace:manage` and invite members by email. Add abilities to workspace roles with `workspaceGrants`.' : ''}${workspaces ? ` [Members and access](${GUIDES}/workspace-members.md) says who may call a route and how people join.` : ''}

${renderFirstAdmin(decisions)}

Run \`bun run db:seed\` to create the local member \`demo@example.com\` with password \`StrataDemo!ChangeMe\`. With \`APP_ENV=local\`, account mail is printed in the server log with its link.

${renderInstallers(decisions)}

${decisions.react ? '' : '`bun strata route:list` lists the account routes. '}The [sign-in guide](${GUIDES}/auth.md) covers the account routes, credentials, MFA and encrypted email.
`;
}

/** The Compose port variables of each service, with their defaults. */
const COMPOSE_PORTS: Record<Service, string> = {
	postgres: '`POSTGRES_PORT` (5432)',
	redis: '`REDIS_PORT` (6379), `TEST_REDIS_PORT` (6380)',
	mailpit: '`MAILPIT_SMTP_PORT` (1025), `MAILPIT_UI_PORT` (8025)',
};

const SERVICE_NAMES: Record<Service, string> = {
	postgres: 'PostgreSQL',
	redis: 'Redis',
	mailpit: 'SMTP (Mailpit)',
};

function renderSupportingToolsReadme({ services }: Decisions): string {
	return `## Supporting tools

\`docker-compose.yml\` has ${services.map((name) => SERVICE_NAMES[name]).join(', ')}.

\`\`\`bash
${COMPOSE_UP}
\`\`\`

Wait for this command to succeed before migrating. It waits up to 180 seconds for the services to be healthy; inspect \`docker compose ps\` and \`docker compose logs\` if it fails. Increasing \`--wait-timeout\` can accommodate a slow first initialization. These checks do not run application migrations.

Services listen on localhost only. If a port is taken (a local Postgres, or another app), set ${services.map((name) => COMPOSE_PORTS[name]).join(', ')} in \`.env\` and change the port in the matching URLs there; Compose reads \`.env\` too. To use servers already on this machine, point the URLs in \`.env\` at them.
`;
}

function renderProductionReadme(projectName: string, decisions: Decisions): string {
	const { cookie, workspaces, redis, extras } = decisions;

	const image = dockerImageName(projectName);

	const secrets = [
		'`TOKEN_HASH_PEPPER`',
		cookie ? '`SESSION_SECRET`' : '`SIGNED_URL_SECRET`',
		...(extras.metrics ? ['`METRICS_TOKEN`'] : []),
	];

	const logins = [
		`\`${GENERATED_POSTGRES_APP_ROLE}\` (the app)`,
		...(workspaces ? [`\`${operationsRoleName(projectName)}\` (\`OPERATIONS_DATABASE_URL\`)`] : []),
	].join(' and ');

	const start = `\`docker compose --profile prod up -d app${decisions.redisQueue ? ' queue' : ''}\``;

	const startSteps = workspaces
		? `3. Run \`docker compose --profile prod run --rm migrate\`.
4. [Grant the operations login](${GUIDES}/database-roles.md#grant-the-operations-login) its rights, in \`docker compose exec postgres psql -U postgres -d ${appDatabaseName(projectName)}\`. On a new database the server and workers cannot start without them.
5. Run ${start}.`
		: `3. Run \`docker compose --profile prod run --rm migrate\`, then ${start}.`;

	const workspaceNotes = decisions.workspaces
		? `
- \`DATABASE_URL\` is a \`NOBYPASSRLS\` role (\`${GENERATED_POSTGRES_APP_ROLE}\`), and \`OPERATIONS_DATABASE_URL\` a separate non-superuser \`BYPASSRLS\` login to the same database.
- Guest pages run in workspace 1 on the \`APP_URL\` host; a guest request for any other hostname answers 403. Set \`workspaces.subdomains\` in \`src/app.ts\` to serve each workspace at \`<slug>.\` in front of that host, or \`workspaces.publicHost\` for custom domains.
- Reference workspace-owned tables with workspace-scoped keys, and declare shared tables in \`src/db/runtimeGrants.ts\`. See [workspaces](${GUIDES}/workspaces.md).`
		: '';

	return `## Deploy

\`Dockerfile\` builds a production image from the committed \`bun.lock\`:

\`\`\`sh
docker build -t ${image} .
docker run --rm --env-file .env.production --env-file .env.migrate ${image} bun ./node_modules/.bin/strata migrate
docker run --rm --stop-timeout 35 -p 3000:3000 --env-file .env.production ${image}
\`\`\`
${workspaces ? `\nAfter the first \`migrate\`, [grant the operations login](${GUIDES}/database-roles.md#grant-the-operations-login) its rights before you start the server.\n` : ''}
To run it against the Compose services, production needs an \`APP_URL\` that is not localhost (\`http://app.localhost:3000\` works) and passwords of its own, since the development ones are refused:

1. Create the login${workspaces ? 's' : ''}, ${logins}, as in [database roles](${GUIDES}/database-roles.md), with ${workspaces ? 'passwords of their own' : 'a password of its own'}. One that \`bun run db:migrate\` already made needs only a new password: \`docker compose exec postgres psql -U postgres -c "ALTER ROLE <role> PASSWORD '<password>'"\`. Give \`postgres\` one the same way${redis ? ', and Redis one with `REDIS_PASSWORD` in `.env`' : ''}.
2. Put the new passwords in the URLs of \`.env\` too: development and tests use the same services.
${startSteps}

Workers run from the same image: ${decisions.redisQueue ? '`strata queue:work` and ' : ''}\`strata outbox:work\` for durable listeners. Configure HTTP readiness on \`/ready\` and HTTP liveness on \`/live\`; \`GET /ready\` and \`GET /health\` return 503 until all migrations in the deployed code are recorded. Worker containers have no HTTP probe by default. Choose a stop timeout longer than \`SHUTDOWN_TIMEOUT_MS\`.${redis ? ' Set `REDIS_PASSWORD` on the Compose service and use it in `REDIS_URL`.' : ''} Behind a TLS-intercepting proxy, build with \`--secret id=proxy_ca,src=/path/to/proxy-ca.pem\`.

## Production

Run \`APP_ENV=production bun strata secrets:check\` with the deployment environment first. An unset \`APP_ENV\` counts as production.

- Set \`APP_URL\` to the public origin. ${cookie ? 'Browser forms are accepted from this origin in production, including behind a TLS-terminating proxy. ' : ''}Set \`APP_KEY_PREFIX\` to a unique value when sharing Redis.
- Set ${secrets.join(', ')} and \`KMS_ENCRYPTION_KEYRING\` where used, each 32 characters or more; \`change-me\` values are refused.
- Set \`DATABASE_URL\`, \`QUEUE_DRIVER\`, \`CACHE_DRIVER\` and \`STORAGE_DRIVER\`; the image carries none of \`.env\`.
- Set \`MAIL_DRIVER=smtp\` and the SMTP settings.${decisions.token ? '\n- Set `API_TOKEN_DEFAULT_EXPIRY_DAYS`, the lifetime of API tokens in days.' : ''}
- \`APP_DATABASE_URL\`, when set, is the runtime URL instead of \`DATABASE_URL\`.
- Keep migration credentials (\`MIGRATION_DATABASE_URL\`) out of the HTTP and worker environment.
- Set \`CORS_ALLOWED_ORIGINS\` for cross-origin browsers and \`TRUSTED_PROXIES\` behind a proxy.
- Keep \`AUTH_DEV_HEADERS=false\` and \`WORKSPACE_DEV_HEADERS=false\`.${workspaceNotes}

Bun >=${SUPPORTED_BUN_VERSION} is required, as is PostgreSQL ${MINIMUM_POSTGRES_MAJOR} or newer and, whenever \`REDIS_URL\` is set, Redis ${GENERATED_REDIS_MINIMUM} or newer (boot refuses an older server); later patch, minor and major releases of each are accepted. See [deployment](${GUIDES}/deployment.md) and [database roles](${GUIDES}/database-roles.md).
`;
}

function renderReadme(projectName: string, decisions: Decisions): string {
	const next = [
		`cd ${projectName}`,
		'bun install',
		'bun strata env:init',
		COMPOSE_UP,
		'bun run db:migrate',
		'bun run dev',
	];

	const extras = selectedExtras(decisions);

	return `# ${projectName}

Strata app generated by \`create-strata\` ${STARTER_VERSION}. AI coding agents: read [AGENTS.md](AGENTS.md).

## Run it

It needs PostgreSQL, which \`${COMPOSE_UP}\` starts.

\`\`\`sh
${next.join('\n')}
\`\`\`

${decisions.react ? 'Open http://localhost:3000.' : 'Check the API at http://localhost:3000/ready.'} The local server listens on 127.0.0.1 only; set \`HOST=0.0.0.0\` to open it to other machines. ${decisions.workspaces ? 'On an empty local database, `db:migrate` creates the default workspace (ID 1). It does not create accounts. ' : ''}\`env:init\` creates a private \`.env\` from \`.env.example\`; keep it out of version control.

${renderSupportingToolsReadme(decisions)}
## A first resource

\`\`\`sh
bun strata make:resource Product --crud --fields="name:string,price:decimal"
bun strata migrate
bun strata route:list --path=products
\`\`\`

This writes a model, migration, requests, controller, resource presenter, policy, factory, seeder,
feature test and routes. The policy allows ${decisions.workspaces ? 'the administrators of the workspace' : 'administrators'} only until you change it. In your own code:

\`\`\`ts
import { DB } from "@getstrata/framework/database";
import { Product } from "./models/Product.ts";

const products = await Product.where({ name: "Notebook" }).get();
await DB.transaction(() => Product.create({ name: "Notebook" }));
\`\`\`
${decisions.workspaces ? '\nBusiness routes run in the workspace transaction. In commands, select it with `withWorkspace`. Keep `workspace_id` out of request validation and fillable fields.\n' : ''}
After a migration changes a table, \`bun strata model:check\` reports what differs and \`bun strata model:sync Product\` rewrites the model's fields.

## Layout

- ${decisions.react ? '`src/routes/web.ts`, `src/routes/api.ts`' : '`src/routes/api.ts`'}: your routes.
- \`src/http/\`: controllers and request validation.
- \`src/models/\` and \`src/policies/\`: models and access rules, registered because they are there.
- \`src/db/migrations/\`: schema changes, applied in file-name order (\`db:fresh\` resets development).
- \`src/config/auth.ts\`: accounts and sign-in.
- \`src/app.ts\`: the application definition.
${decisions.react ? '- `resources/js/`: React pages rendered on the server, in `pages/` (such as `resources/js/pages/home.tsx`), with `layout.tsx` around them. A page runs in the browser only when it exports `hydrate = true`.\n' : ''}
\`dev\` and \`start\` run HTTP only. ${decisions.redisQueue ? 'Redis jobs need `bun run queue:work` in another terminal (requires `REDIS_URL`). ' : ''}Durable events need \`bun run outbox:work\`; apps that publish no durable events do not need it. Run \`bun strata schedule:run\` every minute: it runs your tasks from \`src/schedule.ts\` and deletes expired data. \`bun strata help\` lists commands and \`bun strata doctor\` checks your services.

${renderAccountsReadme(decisions)}
${renderIntegrationsReadme(decisions)}
## Test

\`\`\`sh
bun run db:migrate:test
bun run test
\`\`\`

A feature test talks HTTP to the application, for example after \`make:resource Project --crud\`:

\`\`\`ts
${FEATURE_TEST_EXAMPLE}\`\`\`

\`bun run test\` gives each test 30 s and reads \`TEST_DATABASE_URL\`${decisions.workspaces ? ' and `TEST_OPERATIONS_DATABASE_URL`' : ''} from \`.env\`: a separate database, never the development one; \`bun run db:fresh:test\` resets it.${decisions.workspaces ? ' The migration creates workspace 1 on an empty test database.' : ''}${decisions.redis ? ' The tests of the Redis drivers use `TEST_REDIS_URL`, the `redis-test` service of Compose.' : ''}${decisions.ci ? ' `.github/workflows/ci.yml` runs the same steps on every push to main and every pull request.' : ''} See [testing](${GUIDES}/testing.md).

## OpenAPI

\`bun strata openapi:generate\` writes the contract and \`bun strata openapi:check\` verifies it in CI; add \`--sdk\` for a typed client. See [commands](${GUIDES}/commands.md#typed-api-client).

${renderProductionReadme(projectName, decisions)}
## Reference

| Layer | Choice |
|-------|--------|
| Frontend | \`${decisions.react ? 'react' : 'api'}\` |
| Database | \`postgres\` |
| Auth | \`${authLabel(decisions)}\` |
| Workspaces | \`${decisions.workspaces ? 'yes' : 'no'}\` |
| Cache | \`${decisions.redisCache ? 'redis' : 'array'}\` |
| Queue | \`${decisions.redisQueue ? 'redis' : 'sync'}\` |
| Mail | \`${decisions.smtp ? 'smtp' : 'log'}\` |
| Docker Compose | ${decisions.services.join(', ')} |
${extras.length > 0 ? `| Extras | ${extras.join(', ')} |\n` : ''}
Framework guides: [all guides](${GUIDES}/README.md), [getting started](${GUIDES}/getting-started.md), [routing](${GUIDES}/routing.md), [sign-in](${GUIDES}/auth.md), [commands](${GUIDES}/commands.md).
`;
}

/** Capabilities this app lacks, which the CLI switches on. */
function renderInstallers({ react, token, extras }: Decisions): string {
	const missing = [
		...(extras.scim ? [] : ['`scim`']),
		...(react && !extras.github ? ['`github`'] : []),
		...(react && !extras.oidc ? ['`oidc`'] : []),
		...(react && !extras.saml ? ['`saml`'] : []),
		...(react && !token ? ['`api-tokens`'] : []),
		...(extras.passkeys ? [] : ['`passkeys`']),
		...(extras.billing ? [] : ['`billing`']),
		...(extras.webhooks ? [] : ['`webhooks`']),
	];

	return missing.length === 0
		? ''
		: `Add a capability later with \`bun strata install <name>\`: ${missing.join(', ')}. It adds the package, settings and tables the capability needs, sets its flag in \`src/config/auth.ts\` (\`src/app.ts\` for billing and webhooks) and prints what is left to do.`;
}

export { GENERATED_REDIS_MINIMUM, renderReadme };
