import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { usage } from '../../../packages/strata-starter/src/parseArgs.ts';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory.ts';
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

	test('token API keeps billing and webhooks and omits explicitly selected GitHub OAuth', () => {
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

		expect(await readFile(join(app, 'src/config/auth.ts'), 'utf8')).toContain('github: true');
		expect(env).toContain('GITHUB_REDIRECT_URI=http://localhost:3000/auth/github/callback');
		expect(env).toMatch(/^OAUTH_STATE_SECRET=.*change-me/m);
		const routes = await generatedRouteInventory([
			'--frontend=react',
			'--auth=cookie',
			'--oauth-github',
		]);

		expect(routes['/auth/github GET']).toBeDefined();
		expect(routes['/auth/github/callback GET']).toMatchObject({
			options: { identity: true },
			openApi: { summary: 'Complete GitHub sign-in' },
		});
		const login = await readFile(join(app, 'resources/js/Pages/Auth/Login.tsx'), 'utf8');

		expect(login).toContain('/auth/github');
	});

	test('--oidc writes PKCE cookie routes that start through createAuthorization', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'oidc-app',
			'--frontend=react',
			'--auth=cookie',
			'--oidc',
			'--yes',
		]);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(await readFile(join(app, 'src/config/auth.ts'), 'utf8')).toContain('oidc: true');
		expect(env).toContain('\nOIDC_ISSUER=\n');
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

		const routes = await generatedRouteInventory(['--frontend=react', '--auth=cookie', '--oidc']);

		expect(routes['/auth/oidc GET']).toBeDefined();
		expect(routes['/auth/oidc/callback GET']).toMatchObject({
			options: { identity: true },
			openApi: { summary: 'Complete OIDC sign-in' },
		});
		const login = await readFile(join(app, 'resources/js/Pages/Auth/Login.tsx'), 'utf8');

		expect(login).toContain('data.oidcLogin');
		expect(login).toContain('href="/auth/oidc"');
		const composition = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(composition).toContain('defineApp({');
		const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

		expect(config).toContain('"frontend": "react"');
	});

	test('token API omits --oidc', () => {
		const layers = fixtureLayers(parseFixtureArgs(['app', '--frontend=api', '--oidc', '--yes']));

		expect(layers.extras.oidc).toBe(false);
	});

	test.each([
		['bill-app', ['--billing'], 'none', ['0004_billing_schema'], [true, false]],
		['hook-app', ['--webhooks'], 'none', ['0004_webhooks_schema'], [false, true]],
		[
			'both-app',
			['--tenancy=rls', '--webhooks', '--billing'],
			'rls',
			['0004_webhooks_schema', '0005_billing_schema'],
			[true, true],
		],
	])(
		'%s switches the integrations on and owns only their migrations',
		async (name, flags, tenancy, migrations, [billing, webhooks]) => {
			const root = await tempDir();

			const app = generateFromArgs(root, [name, ...flags, '--yes']);

			const composition = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

			expect(composition).toContain(`billing: ${billing},`);
			expect(composition).toContain(`webhooks: ${webhooks},`);

			for (const migration of migrations) {
				const source = await readFile(join(app, `src/db/migrations/${migration}.ts`), 'utf8');

				expect(source).toContain(`("${migration}", {\n  rls: ${tenancy === 'rls'},\n});`);
			}

			for (const owned of ['src/billing', 'src/webhooks', 'src/jobs', 'src/http/controllers']) {
				expect(readdirSync(join(app, 'src')).includes(owned.slice(4))).toBe(false);
			}

			const env = await readFile(join(app, '.env.example'), 'utf8');

			expect(/^STRIPE_WEBHOOK_SECRET=$/m.test(env)).toBe(billing === true);

			const readme = await readFile(join(app, 'README.md'), 'utf8');

			expect(readme.includes('verifies the Stripe signature before it resolves')).toBe(
				billing === true,
			);
		},
	);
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
