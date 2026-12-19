import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { usage } from '../../../packages/strata-starter/src/parseArgs.ts';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

const tempDirectories: string[] = [];

afterEach(async () => {
	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}
});

async function tempDir(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-integrations-'));

	tempDirectories.push(directory);

	return directory;
}

function generateFromArgs(directory: string, argv: string[]): string {
	const flags = parseFixtureArgs(argv);

	const name = flags.projectName ?? 'app';

	generateProject({
		projectName: name,
		targetDir: join(directory, name),
		layers: fixtureLayers(flags),
		templateRoot: resolveTemplateRoot(),
	});

	return join(directory, name);
}

describe('create-strata integration extras', () => {
	test('usage lists oauth, billing, and webhook flags', () => {
		const text = usage();

		expect(text).toContain('--oauth-github');
		expect(text).toContain('--oidc');
		expect(text).toContain('--billing');
		expect(text).toContain('--webhooks');
	});

	test('token API keeps billing and webhooks and drops GitHub OAuth', () => {
		const layers = fixtureLayers(
			parseFixtureArgs([
				'app',
				'--frontend=api',
				'--oauth-github',
				'--billing',
				'--webhooks',
				'--yes',
			]),
		);

		expect(layers.extras.oauthGithub).toBe(false);
		expect(layers.extras.billing).toBe(true);
		expect(layers.extras.webhooks).toBe(true);
	});

	test('--oauth-github writes GitHub cookie routes and a login link', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'gh-app',
			'--frontend=react',
			'--auth=cookie',
			'--oauth-github',
			'--yes',
		]);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

		// The generation-time choice is an application default, so production keeps it.
		expect(config).toContain('"FEATURE_OAUTH": "true"');
		expect(env).not.toContain('FEATURE_OAUTH=');
		expect(env).toContain('GITHUB_REDIRECT_URI=http://localhost:3000/auth/github/callback');
		expect(env).toMatch(/^OAUTH_STATE_SECRET=.*change-me/m);
		const auth = await readAuthSources(app);

		expect(auth).toContain('"/auth/github"');
		expect(auth).toContain('"/auth/github/callback"');
		expect(auth).toContain('GitHubOAuthProvider');
		expect(auth).toContain(
			'authServices.workflows.completeSsoLogin(_ports, request, profile, "github")',
		);
		const login = await readFile(join(app, 'resources/js/Pages/Auth/Login.tsx'), 'utf8');

		expect(login).toContain('/auth/github');
	});

	test('--oidc writes PKCE cookie routes and does not call getAuthorizationUrl', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'oidc-app',
			'--frontend=react',
			'--auth=cookie',
			'--oidc',
			'--yes',
		]);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		const appConfig = await readFile(join(app, 'src/config/app.ts'), 'utf8');

		expect(appConfig).toContain('"FEATURE_OAUTH": "true"');
		expect(env).toContain('OIDC_ISSUER=http://127.0.0.1:8080');
		expect(env).toContain('OIDC_REDIRECT_URI=http://localhost:3000/auth/oidc/callback');
		expect(env.split('\n').some((line) => line.startsWith('OIDC_ALLOW_PRIVATE='))).toBe(false);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('OIDC_ALLOW_PRIVATE=true');
		expect(readme).toContain('Loopback issuers work outside production');
		const { createAuthRuntimeConfig } = await import('@getstrata/bootstrap/auth/runtimeConfig');

		const { assertSafeOutboundUrl } = await import('@getstrata/core/security/safeUrl');

		for (const production of [false, true]) {
			const config = createAuthRuntimeConfig(
				{
					environment: {
						APP_ENV: production ? 'production' : 'local',
						SESSION_SECRET: 'oidc-fixture-session-secret-of-sufficient-length',
						TOKEN_HASH_PEPPER: 'oidc-fixture-token-pepper-of-sufficient-length',
						OIDC_ALLOW_PRIVATE: 'true',
					},
					production,
					jwtSecret: '',
					sessionSecret: 'oidc-fixture-session-secret-of-sufficient-length',
				},
				{ users: true, cookie: true, token: false, jwt: false, signedUrls: true, oidc: true },
			);

			expect(config.oidc.networkPolicy).toEqual({ production, allowPrivate: true });
			const privateIssuer = 'https://10.1.2.3/oidc';

			if (production) {
				expect(() => assertSafeOutboundUrl(privateIssuer, config.oidc.networkPolicy)).toThrow(
					'Webhook URL targets a blocked host.',
				);
			} else {
				expect(assertSafeOutboundUrl(privateIssuer, config.oidc.networkPolicy).href).toBe(
					privateIssuer,
				);
			}
		}

		const auth = await readAuthSources(app);

		expect(auth).toContain('"/auth/oidc"');
		expect(auth).toContain('"/auth/oidc/callback"');
		expect(auth).toContain('createAuthorization');
		expect(auth).toContain('sealOidcPkceCookie');
		expect(auth).toContain('readOidcPkceCookie');
		expect(auth).not.toContain('getAuthorizationUrl');
		const login = await readFile(join(app, 'resources/js/Pages/Auth/Login.tsx'), 'utf8');

		expect(login).toContain('data.oidcLogin');
		expect(login).toContain('href="/auth/oidc"');
		const composition = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(composition).toContain('defineApp({');
		const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

		expect(config).toContain('"frontend": "react"');
		// The workflow normalizes the provider's address (tests/integration/accountFlows).
		expect(auth).toContain(
			'authServices.workflows.completeSsoLogin(_ports, request, profile, "oidc")',
		);
	});

	test('token API drops --oidc', () => {
		const layers = fixtureLayers(parseFixtureArgs(['app', '--frontend=api', '--oidc', '--yes']));

		expect(layers.extras.oidc).toBe(false);
	});

	test('--billing writes the Stripe stub module and migration', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'bill-app',
			'--frontend=api',
			'--tenancy=rls',
			'--billing',
			'--yes',
		]);

		expect(existsSync(join(app, 'src/http/controllers/BillingController.ts'))).toBe(true);
		expect(existsSync(join(app, 'src/db/migrations/0002_billing_schema.ts'))).toBe(true);
		const billing =
			(await readFile(join(app, 'src/http/controllers/BillingController.ts'), 'utf8')) +
			(await readFile(join(app, 'src/routes/api.ts'), 'utf8'));

		expect(billing).toContain('/billing/webhooks/stripe');
		expect(billing).toContain('/api/v1/billing/subscription');
		expect(billing).toContain('verifyStripeWebhookSignature');
		expect(billing).toContain('kernel.route(controller.subscription, { auth: "required" })');
		expect(billing).toContain(
			'kernel.route(controller.stripeWebhook, { identity: true, csrf: "exempt" })',
		);
		expect(billing).not.toContain('withErrorHandling');
		expect(billing).toContain('applyStripeWebhook');
		expect(billing).not.toContain('runWithMigrationBypass(');
		const hook = await readFile(join(app, 'src/billing/applyStripeWebhook.ts'), 'utf8');

		expect(hook).toContain('async function applyStripeWebhook');
		expect(hook).toContain('function isStripeWebhookEvent(value: unknown)');
		expect(hook).not.toContain('tenant.plan');
		expect(billing).toContain(
			'INSERT INTO stripe_webhook_event (id, event_type) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1 AS recorded',
		);
		expect(billing).toContain('await applyStripeWebhook(event, { ...ports, database });');
		expect(billing).toContain('{ error: "Invalid Stripe event." }, { status: 400 }');
		const migration = await readFile(join(app, 'src/db/migrations/0002_billing_schema.ts'), 'utf8');

		expect(migration).toContain('stripe_webhook_event');
		expect(migration).toContain('stripe_customer_id');
		const env = await readFile(join(app, '.env.example'), 'utf8');

		const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

		expect(config).toContain('"FEATURE_BILLING": "true"');
		expect(env).not.toContain('FEATURE_BILLING=');
		expect(env).toMatch(/^STRIPE_WEBHOOK_SECRET=.*change-me/m);
		const api = await readFile(join(app, 'docs/API.md'), 'utf8');

		expect(api).toContain('/billing/webhooks/stripe');
		const composition = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(composition).toContain('defineApp({');
		expect(existsSync(join(app, 'src/bootstrap/providers/queue.ts'))).toBe(false);
	});

	test('--webhooks writes webhook.dispatch and an explicit event dispatcher', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['hook-app', '--webhooks', '--yes']);

		const job = await readFile(join(app, 'src/jobs/dispatchOutboundWebhookJob.ts'), 'utf8');

		expect(job).toContain('static override readonly jobName = "webhook.dispatch"');
		expect(job).toContain('webhookSignatureHeaderValue({');
		expect(job).toContain('allowPrivate: allowPrivate === true');
		expect(job).toContain('allowHttp: payload.allowPrivate');
		expect(job).toContain('VALUES ($1, $2, $3, $4, $5, $6)');
		expect(job).toContain('payload.event');
		expect(job).toContain('SELECT url, secret, active FROM webhooks WHERE id = $1');
		expect(job).toContain('context?.withTenantDatabase');
		expect(job).toContain('Webhook delivery requires an owned queue invocation.');
		expect(job).not.toContain('runWithMigrationBypass(');
		expect(job).not.toContain('"notes.created"');
		expect(existsSync(join(app, 'src/listeners/noteCreatedWebhookListener.ts'))).toBe(false);
		const dispatcher = await readFile(join(app, 'src/webhooks/dispatchWebhook.ts'), 'utf8');

		expect(dispatcher).toContain('dispatchWebhook');
		expect(dispatcher).toContain('export function webhookDispatchPorts(');
		expect(dispatcher).toContain('deliveryId: crypto.randomUUID()');
		expect(dispatcher).toContain('SELECT id, active, events FROM webhooks');
		// The queued payload names the subscription; URL and secret stay in the database.
		expect(dispatcher).not.toContain('hook.secret');
		expect(dispatcher).not.toContain('hook.url');
		expect(dispatcher).not.toMatch(/SELECT [^"]*\b(url|secret)\b/);
		expect(dispatcher).not.toContain('Note');
		expect(existsSync(join(app, 'src/db/migrations/0002_webhooks_schema.ts'))).toBe(true);
		const composition = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(composition).toContain('defineApp({');
		expect(dispatcher).not.toContain('setActiveApplicationContext');
	});

	test('postgres webhooks and billing use $1 placeholders', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'pg-app',
			'--tenancy=rls',
			'--webhooks',
			'--billing',
			'--yes',
		]);

		const job = await readFile(join(app, 'src/jobs/dispatchOutboundWebhookJob.ts'), 'utf8');

		expect(job).toContain('VALUES ($1, $2, $3, $4, $5, $6)');
		expect(job).not.toContain('VALUES (?, ?, ?, ?, ?, ?)');
		const billing =
			(await readFile(join(app, 'src/http/controllers/BillingController.ts'), 'utf8')) +
			(await readFile(join(app, 'src/routes/api.ts'), 'utf8'));

		expect(billing).toContain('tenant_id = $1');
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('HTML admin and storefront paths are not');
	});

	test('billing after webhooks uses 0003 for the billing migration', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['both-app', '--webhooks', '--billing', '--yes']);

		expect(existsSync(join(app, 'src/db/migrations/0002_webhooks_schema.ts'))).toBe(true);
		expect(existsSync(join(app, 'src/db/migrations/0003_billing_schema.ts'))).toBe(true);
	});
});

test('packaged webhook options retain production private-network restriction and owner snapshot', async () => {
	const { createApplicationServices, APPLICATION_WEBHOOKS } =
		await import('../../../src/bootstrap/application/services');

	const { createApplication, defineProvider } = await import('@getstrata/core/runtime/application');

	for (const APP_ENV of ['local', 'production']) {
		const environment = {
			APP_ENV,
			WEBHOOK_ALLOW_PRIVATE: 'true',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
		};

		const services = createApplicationServices(
			environment,
			async () => {
				throw new Error('No database should be used by webhook configuration.');
			},
			process.cwd(),
		);

		environment.WEBHOOK_ALLOW_PRIVATE = 'false';
		const application = createApplication({
			providers: [defineProvider({ name: 'webhook.options', services })],
		});

		try {
			await application.start();
			await application.run((scope) =>
				expect(scope.resolve(APPLICATION_WEBHOOKS).allowPrivate).toBe(APP_ENV === 'local'),
			);
		} finally {
			await application.stop();
		}
	}
});

async function readAuthSources(app: string): Promise<string> {
	const paths = [
		'src/http/controllers/AuthController.ts',
		'src/routes/api.ts',
		'src/routes/web.ts',
	];

	const web = join(app, 'src/http/controllers/AuthWebController.ts');

	if (existsSync(web)) {
		paths.push('src/http/controllers/AuthWebController.ts');
	}

	return (await Promise.all(paths.map((path) => readFile(join(app, path), 'utf8')))).join('\n');
}
