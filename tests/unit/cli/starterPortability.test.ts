import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import {
	generateProject,
	printNextSteps,
	resolveProjectTarget,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import { parseCreateStrataArgs } from '../../../packages/strata-starter/src/parseArgs.ts';
import { testDatabaseUrl } from '../../../packages/strata-starter/src/renderEnvironment.ts';
import { gitEnvironment } from '../../../scripts/git-environment.ts';
import { git } from '../../helpers/git.ts';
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
	const directory = await mkdtemp(join(tmpdir(), 'strata-portability-'));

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

describe('resolveProjectTarget', () => {
	test('accepts a bare project name relative to the cwd', () => {
		expect(resolveProjectTarget('my-app', '/work')).toEqual({
			projectName: 'my-app',
			targetDir: '/work/my-app',
		});
	});

	test('accepts an absolute directory path and uses the basename as the project name', () => {
		expect(resolveProjectTarget('/tmp/nested/deep-app', '/work')).toEqual({
			projectName: 'deep-app',
			targetDir: '/tmp/nested/deep-app',
		});
	});

	test('accepts a relative directory path', () => {
		expect(resolveProjectTarget('./sub/dir-app', '/work')).toEqual({
			projectName: 'dir-app',
			targetDir: '/work/sub/dir-app',
		});
	});

	test('still rejects an unusable basename', () => {
		expect(() => resolveProjectTarget('/tmp/bad name!', '/work')).toThrow(
			/letters, numbers, hyphens, and underscores/,
		);
	});
});

describe('database portability', () => {
	test('the starter schema keeps unbounded TEXT columns', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'pg-text',
			'--frontend=react',
			'--auth=cookie-token',
			'--yes',
		]);

		const migrate = await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8');

		expect(migrate).toContain('email TEXT NOT NULL UNIQUE');
		expect(migrate).not.toContain('VARCHAR(255)');
	});

	test('postgres ensureAppDatabase delegates to the framework provisioning helper', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['myapp2', '--yes']);

		const ensure = await readFile(join(app, 'src/bootstrap/ensureDatabase.ts'), 'utf8');

		expect(ensure).toContain('ensureDatabase({ runtimeUrl: connection.url');
		expect(ensure).toContain('from "@getstrata/bootstrap/databaseCommands"');
		expect(ensure).not.toContain('CREATE DATABASE');
	});
});

describe('database name resolution', () => {
	test('no layer combination renames the database to a _test suffix', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['acme-postgres', '--yes']);

		const ensure = await readFile(join(app, 'src/bootstrap/ensureDatabase.ts'), 'utf8');

		const env = await readFile(join(app, '.env.example'), 'utf8');

		// Only the dedicated test URLs name the _test database; the app's own never do.
		expect(ensure).not.toContain('_test');
		expect(env).toMatch(/^DATABASE_URL=.*\/acme_postgres$/m);
		expect(env).toMatch(/^MIGRATION_DATABASE_URL=.*\/acme_postgres$/m);
		expect(env).toMatch(
			/^TEST_DATABASE_URL=postgresql:\/\/strata_app:.*\/_strata_acme_postgres_[0-9a-f]{12}_test$/m,
		);
		expect(env).toMatch(
			/^TEST_MIGRATION_DATABASE_URL=postgresql:\/\/postgres:.*\/_strata_acme_postgres_[0-9a-f]{12}_test$/m,
		);
	});

	test('APP_DATABASE_URL stays the documented override', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['ovr', '--yes']);

		const ensure = await readFile(join(app, 'src/bootstrap/ensureDatabase.ts'), 'utf8');

		expect(ensure).toContain('databaseOptions(environment)');
		const database = await readFile(join(app, 'src/bootstrap/database.ts'), 'utf8');

		expect(database).toContain('resolveDatabaseOptions(databaseEnvironment(environment)');
		expect(database).toContain('!environment.APP_DATABASE_URL?.trim()');
		expect(database).toContain('!environment.DATABASE_URL?.trim()');

		// The override is discoverable from the app itself, not only from source.
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('# APP_DATABASE_URL=');
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('## Database');
		expect(readme).toContain('APP_DATABASE_URL');
	});
});

describe('PostgreSQL is the only database', () => {
	test('flags the starter no longer offers fail as unknown options', () => {
		for (const [argv, option] of [
			[['demo', '--database=sqlite', '--yes'], '--database=sqlite'],
			[['demo', '--database=postgres', '--yes'], '--database=postgres'],
			[['demo', '--database', 'postgres', '--yes'], '--database'],
			[['demo', '--no-mfa', '--yes'], '--no-mfa'],
			[['demo', '--no-email-verification', '--yes'], '--no-email-verification'],
		] as const) {
			expect(() => parseFixtureArgs([...argv])).toThrow(
				`Unknown option ${option}. Pass --help to list flags.`,
			);
		}

		// The fixture helper reads --auth itself, so the generator's parser is called directly.
		expect(() => parseCreateStrataArgs(['demo', '--auth=cookie', '--yes'])).toThrow(
			'Unknown option --auth=cookie. Pass --help to list flags.',
		);
	});

	test('rls is kept without a notice', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

		try {
			const layers = fixtureLayers(parseFixtureArgs(['demo', '--tenancy=rls', '--yes']));

			expect(layers.tenancy).toBe('rls');
			expect(warn.mock.calls.some((call) => String(call[0]).includes('tenancy'))).toBe(false);
		} finally {
			warn.mockRestore();
		}
	});
});

describe('extras flags match the wizard', () => {
	test('token auth supports SCIM and authenticator enrollment', () => {
		const layers = fixtureLayers(
			parseFixtureArgs(['app', '--auth=token', '--mfa', '--scim', '--yes']),
		);

		expect(layers.extras.mfa).toBe(true);
		expect(layers.extras.scim).toBe(true);
	});

	test('API cookies keep JSON extras and omit browser SSO', () => {
		const layers = fixtureLayers(
			parseFixtureArgs([
				'api-cookie',
				'--frontend=api',
				'--auth=cookie',
				'--mfa',
				'--email-verification',
				'--scim',
				'--oauth-github',
				'--oidc',
				'--yes',
			]),
		);

		expect(layers.extras.mfa).toBe(true);
		expect(layers.extras.emailVerification).toBe(true);
		expect(layers.extras.scim).toBe(true);
		expect(layers.extras.oauthGithub).toBe(false);
		expect(layers.extras.oidc).toBe(false);
	});

	test('cookie auth keeps every extra', () => {
		const layers = fixtureLayers(
			parseFixtureArgs([
				'app',
				'--frontend=react',
				'--auth=cookie',
				'--mfa',
				'--scim',
				'--email-verification',
				'--yes',
			]),
		);

		expect(layers.extras.mfa).toBe(true);
		expect(layers.extras.scim).toBe(true);
		expect(layers.extras.emailVerification).toBe(true);
	});
});

describe('server-rendered React wiring', () => {
	test('React renders inside the app without a client package or build step', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['react-app', '--frontend=react', '--yes']);

		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.dependencies.react).toBeDefined();
		expect(manifest.dependencies['react-dom']).toBeDefined();
		expect(manifest.scripts['frontend:build']).toBeUndefined();
		expect(manifest.scripts['frontend:install']).toBeUndefined();
		expect(existsSync(join(app, 'frontend'))).toBe(false);
		expect(existsSync(join(app, 'views'))).toBe(false);
		const renderer = await readFile(join(app, 'resources/js/render.tsx'), 'utf8');

		expect(renderer).toContain('from "react-dom/server"');
		expect(renderer).toContain('renderToString(');
		expect(await readFile(join(app, 'README.md'), 'utf8')).not.toContain('bun run frontend:build');
	});

	test('API apps have no React pages or frontend scripts', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['api-app', '--frontend=api', '--yes']);

		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.scripts['frontend:build']).toBeUndefined();
		expect(manifest.scripts['frontend:install']).toBeUndefined();
		expect(existsSync(join(app, 'frontend'))).toBe(false);
		expect(existsSync(join(app, 'resources/js/render.tsx'))).toBe(false);
	});

	test('React pages only link to routes the generated backend serves', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'react-token',
			'--frontend=react',
			'--auth=token',
			'--yes',
		]);

		const pages = join(app, 'resources/js/Pages');

		for (const stale of ['Organizations.tsx', 'Projects.tsx', 'Tasks.tsx']) {
			expect(existsSync(join(pages, stale))).toBe(false);
		}

		const shell = await readFile(join(app, 'resources/js/Layouts/App.tsx'), 'utf8');

		expect(shell).not.toContain('organizations');
		expect(shell).not.toContain('projects');
		expect(shell).not.toContain('tasks');
		const home = await readFile(join(pages, 'Home.tsx'), 'utf8');

		expect(home).toContain('/api/v1/auth/login');
		expect(home).not.toContain('href="/login"');
		expect(existsSync(join(pages, 'Auth/Login.tsx'))).toBe(false);
	});
});

describe('generated login defaults', () => {
	test('public auth pages never embed development credentials', async () => {
		const root = await tempDir();

		for (const [frontend, auth] of [
			['react', 'token'],
			['react', 'cookie'],
			['react', 'cookie-token'],
		] as const) {
			const app = generateFromArgs(root, [
				`login-${frontend}-${auth}`,
				`--frontend=${frontend}`,
				`--auth=${auth}`,
				'--yes',
			]);

			const publicPages = [
				await readFile(join(app, 'resources/js/Pages/Home.tsx'), 'utf8'),
				await readFile(join(app, 'resources/js/Layouts/App.tsx'), 'utf8'),
			];

			if (auth.includes('cookie')) {
				const login = await readFile(join(app, 'resources/js/Pages/Auth/Login.tsx'), 'utf8');

				publicPages.push(login);
				expect(login).toContain('autoComplete="username"');
				expect(login).toContain('autoComplete="current-password"');
				expect(login).not.toContain('defaultValue=');
			} else {
				expect(existsSync(join(app, 'resources/js/Pages/Auth/Login.tsx'))).toBe(false);
			}

			for (const page of publicPages) {
				expect(page).not.toContain('StrataDemo!ChangeMe');
				expect(page).not.toContain('demo@example.com');
				expect(page).not.toContain('admin@example.test');
			}

			const readme = await readFile(join(app, 'README.md'), 'utf8');

			const runInstructions = readme.split('## Run it')[1]?.split('Open http://localhost:3000')[0];

			expect(runInstructions).toContain('bun run db:migrate');
			expect(runInstructions).not.toContain('bun run db:seed:demo');
			expect(readme).toContain('Optional development demo accounts');
			expect(readme).toContain('bun run db:seed:demo');
		}
	});
});

describe('generated API docs', () => {
	test('CLI points RLS users to workspace setup before starting the server', () => {
		const layers = fixtureLayers(parseFixtureArgs(['first-run', '--tenancy=rls', '--yes']));

		const log = spyOn(console, 'log').mockImplementation(() => undefined);

		try {
			printNextSteps('first-run', compileStarterFeatures(layers), false);

			const steps = log.mock.calls.flat().join('\n');

			expect(steps).toMatch(/db:migrate.*create workspace 1.*README.md.*bun run dev/s);
		} finally {
			log.mockRestore();
		}
	});

	for (const [frontend, docker] of [
		['react', '--docker'],
		['api', '--no-docker'],
	] as const) {
		test(`${frontend} RLS setup creates only the default workspace after migration (${docker})`, async () => {
			const root = await tempDir();

			const app = generateFromArgs(root, [
				'first-run',
				`--frontend=${frontend}`,
				'--tenancy=rls',
				docker,
				'--yes',
			]);

			const readme = await readFile(join(app, 'README.md'), 'utf8');

			const run = readme.split('## Run it')[1]?.split('Open http://localhost:3000')[0] ?? '';

			const http = readme.split('## Test')[1]?.split('## OpenAPI')[0] ?? '';

			const sql = "INSERT INTO tenant (slug) VALUES ('default') RETURNING id;";

			expect(run.includes('docker compose up')).toBe(docker === '--docker');
			expect(run).toContain('const url = Bun.env.OPERATIONS_DATABASE_URL;');
			expect(run).not.toContain('Bun.env.DATABASE_URL');
			expect(run).toContain('bun run db:migrate');
			expect(run.indexOf(sql)).toBeGreaterThan(run.indexOf('bun run db:migrate'));
			expect(run.indexOf('bun run dev')).toBeGreaterThan(run.indexOf(sql));
			expect(run).not.toContain('db:seed:demo');
			expect(run).not.toContain('TEST_DATABASE_URL');
			expect(readme).toContain('existing approved workspace ID');
			expect(await readFile(join(app, 'AGENTS.md'), 'utf8')).toContain('create workspace 1');

			// The test database is migrated by one command, then gets its own workspace 1.
			expect(http).toContain('const url = Bun.env.TEST_OPERATIONS_DATABASE_URL;');
			expect(http).toContain('bun run db:migrate:test');
			expect(http.indexOf(sql)).toBeGreaterThan(http.indexOf('bun run db:migrate:test'));
			expect(http.indexOf('Then run `bun test`')).toBeGreaterThan(http.indexOf(sql));
		});
	}

	test('non-tenant startup and tests need no workspace or operations connection', async () => {
		const app = generateFromArgs(await tempDir(), ['single', '--tenancy=none', '--yes']);

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).not.toContain('INSERT INTO tenant');
		expect(readme).not.toContain('TEST_OPERATIONS_DATABASE_URL');
		expect(readme).toContain('bun run db:migrate:test');
		expect(readme).toContain('bun run db:migrate\nbun run dev');
	});

	test('Stripe webhook documentation matches the declared exemption and signature check', async () => {
		const app = generateFromArgs(await tempDir(), [
			'stripe',
			'--frontend=api',
			'--billing',
			'--yes',
		]);

		const docs = await readFile(join(app, 'docs/API.md'), 'utf8');

		const routes = await readFile(join(app, 'src/routes/api.ts'), 'utf8');

		const controller = await readFile(
			join(app, 'src/http/controllers/BillingController.ts'),
			'utf8',
		);

		expect(routes).toMatch(/"\/billing\/webhooks\/stripe":[^}]*csrf: "exempt"/);
		expect(controller).toMatch(
			/const body = await request\.clone\(\)\.text\(\);\s+verifyStripeWebhookSignature\(body, request\.headers\.get\("stripe-signature"\), secret\);\s+const event = readStripeEvent\(body\);/,
		);
		expect(docs).toMatch(/\/billing\/webhooks\/stripe.*csrf: 'exempt'.*Stripe signature/);
		expect(docs).not.toContain('CSRF skipped by path');
	});

	test('token auth docs list the login routes that exist', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['docs-tok', '--frontend=api', '--auth=token', '--yes']);

		const docs = await readFile(join(app, 'docs/API.md'), 'utf8');

		for (const guide of [docs, await readFile(join(app, 'README.md'), 'utf8')]) {
			expect(guide).not.toContain('Origin: http://localhost:3000');
			expect(guide).toContain('Bearer-only');
			expect(guide).not.toContain('CSRF_TARGET_ORIGIN');
			expect(guide).not.toContain('X-CSRF-Token');
			expect(guide).toContain('`MAIL_DRIVER=log` redacts signed links');
			expect(guide).toContain('MAIL_DRIVER=smtp');
			expect(guide).toContain('MAIL_HOST=127.0.0.1');
			expect(guide).toContain('MAIL_PORT=1025');
		}

		expect(docs).toContain('`GET` | `/health`');
		expect(docs).toContain('Plain text readiness result, `ok` (200) or `degraded` (503)');
		// /ready is served by createHealthRoutes() in every generated app; document what it checks.
		expect(docs).toContain('`GET` | `/ready`');
		expect(docs).toContain(
			'checks dependency access and the complete migration inventory and returns 503',
		);
		expect(docs).toContain('/api/v1/auth/login');
		expect(docs).toContain('/api/v1/auth/me');
		expect(docs).not.toContain('/api/auth/token');
	});

	for (const auth of ['cookie', 'token', 'cookie-token'] as const) {
		test(`${auth} API documentation only advertises emitted auth routes and neutral registration`, async () => {
			const root = await tempDir();

			const app = generateFromArgs(root, [
				'docs-stack',
				'--frontend=api',
				`--auth=${auth}`,
				'--email-verification',
				'--yes',
			]);

			const docs = await readFile(join(app, 'docs/API.md'), 'utf8');

			const source = await readAuthSources(app);

			for (const row of docs.matchAll(/\| `(GET|POST)` \| `([^`]+)`/g)) {
				const path = row[2];

				if (!path?.startsWith('/api/')) {
					continue;
				}

				expect(source).toContain(`"${path}":`);
			}

			expect(docs).toContain('`POST` | `/api/v1/auth/register`');
			expect(docs).toContain('neutral `{ ok: true }`');

			if (auth === 'cookie') {
				expect(docs).toContain('POST /api/v1/auth/login');
				expect(docs).not.toContain('`GET` | `/`');
				expect(docs).not.toContain('`GET` | `/login`');
				expect(docs).not.toContain('/api/auth/token');
			}
		});
	}

	for (const frontend of ['react', 'api'] as const) {
		test(`${frontend} cookie account routes and documentation match the selected transport`, async () => {
			const root = await tempDir();

			const app = generateFromArgs(root, [
				'cookie-contract',
				`--frontend=${frontend}`,
				'--auth=cookie',
				'--mfa',
				'--email-verification',
				'--yes',
			]);

			const source = await readAuthSources(app);

			const readme = await readFile(join(app, 'README.md'), 'utf8');

			for (const path of [
				'register',
				'forgot-password',
				'reset-password',
				'verify-email',
				'verification-notification',
				'confirm-password',
				'mfa',
			]) {
				expect(source).toContain(`"/api/v1/auth/${path}":`);
			}

			expect(readme.includes('resources/js/Pages/Auth')).toBe(frontend === 'react');
			expect(readme).toContain('JSON cookie account flows');

			for (const path of ['/login', '/register', '/account/mfa']) {
				expect(source.includes(`"${path}":`)).toBe(frontend === 'react');
			}

			expect(source).toContain(
				'kernel.route(controller.enrollMfa, { auth: "verified", passwordConfirm: true, identity: true, workspace: "account" })',
			);
			expect(source).toContain('await authServices.workflows.enrollMfa(_ports, request, user, {');
			expect(readme).toContain('opening the URL with GET does not consume a token');
		});
	}

	test('metrics docs appear only when the extra is on', async () => {
		const root = await tempDir();

		const withMetrics = generateFromArgs(root, [
			'docs-m',
			'--frontend=api',
			'--auth=token',
			'--metrics',
			'--yes',
		]);

		const without = generateFromArgs(root, [
			'docs-nm',
			'--frontend=api',
			'--auth=token',
			'--no-metrics',
			'--yes',
		]);

		expect(await readFile(join(withMetrics, 'docs/API.md'), 'utf8')).toContain('/metrics');
		expect(await readFile(join(without, 'docs/API.md'), 'utf8')).not.toContain('/metrics');
	});

	test('non-api frontends do not ship an API-only doc', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['docs-html', '--frontend=react', '--yes']);

		expect(existsSync(join(app, 'docs/API.md'))).toBe(false);
	});
});

describe('production defaults', () => {
	test('boot does not migrate when APP_ENV=production', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['prod', '--yes']);

		const createApp = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(createApp).toContain('defineApp({');
		expect(createApp).toContain('migrations: { directory: "src/db/migrations" }');
		expect(createApp).not.toContain('migrate: true');
	});

	test('HTML apps explain the FEATURE_PUBLIC_READS default they ship', async () => {
		const root = await tempDir();

		const html = generateFromArgs(root, ['pr-html', '--frontend=react', '--auth=cookie', '--yes']);

		const env = await readFile(join(html, '.env.example'), 'utf8');

		const readme = await readFile(join(html, 'README.md'), 'utf8');

		expect(env).toContain('FEATURE_PUBLIC_READS=false');
		expect(env).toContain('TENANT_DEV_HEADERS=false');
		expect(env).not.toContain('FEATURE_SAML=false');
		expect(env).not.toContain('FEATURE_OAUTH=false');
		expect(env).not.toContain('FEATURE_BILLING=false');
		expect(env).not.toContain('# GITHUB_CLIENT_ID=');
		expect(env).not.toContain('# STRIPE_WEBHOOK_SECRET=');
		expect(env).not.toContain('# WEBHOOK_ALLOW_PRIVATE=true');
		expect(env).toContain('auth: "public-read"');
		expect(readme).toContain('FEATURE_PUBLIC_READS');
		expect(readme).toContain('default requires login');
		expect(readme).toContain('kernel.route(handler, { auth: "public-read" })');
		// Only a tenancy app has a host resolver to configure.
		expect(readme).not.toContain('createPublicTenancy');
		expect(readme).toContain('TENANT_DEV_HEADERS=false');

		const rls = generateFromArgs(root, ['pr-rls', '--frontend=react', '--tenancy=rls', '--yes']);

		const rlsReadme = await readFile(join(rls, 'README.md'), 'utf8');

		const composition = await readFile(join(rls, 'src/bootstrap/createApp.ts'), 'utf8');

		// Guests on any host but APP_URL's answer 403 in production: say where to map hosts.
		expect(rlsReadme).toContain(
			'only the `APP_URL` host maps to workspace 1, so a guest request for any other hostname answers 403',
		);
		expect(composition).toContain('createPublicTenancy: ({ environment }) => {');
		expect(composition).toContain('if (!isProductionEnv(environment)) {');
	});

	test('api apps ship the production-safe default', async () => {
		const root = await tempDir();

		const api = generateFromArgs(root, ['pr-api', '--frontend=api', '--yes']);

		const env = await readFile(join(api, '.env.example'), 'utf8');

		expect(env).toContain('FEATURE_PUBLIC_READS=false');
		expect(env).toContain('TENANT_DEV_HEADERS=false');
	});

	test('every generated placeholder secret carries the change-me marker', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'ph',
			'--frontend=react',
			'--api-tokens',
			'--scim',
			'--metrics',
			'--yes',
		]);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		// The production guard rejects secrets matching /change-me/i, so any
		// placeholder without that marker would slip into production unnoticed.
		const secrets = ['SESSION_SECRET', 'TOKEN_HASH_PEPPER', 'METRICS_TOKEN', 'SCIM_BEARER_TOKEN'];

		for (const name of secrets) {
			const match = env.match(new RegExp(`^${name}=(.+)$`, 'm'));

			if (match?.[1]) {
				expect(match[1]).toMatch(/change-me/i);
			}
		}
	});
});

describe('generated deploy files', () => {
	test('cookie app gets a production Dockerfile without a storage volume', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'deploy-lite',
			'--frontend=react',
			'--auth=cookie',
			'--yes',
		]);

		const dockerfile = await readFile(join(app, 'Dockerfile'), 'utf8');

		expect(dockerfile).toContain('FROM oven/bun:1.5.0 AS deps');
		expect(await readFile(join(app, '.bun-version'), 'utf8')).toBe('1.5.0\n');
		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.engines.bun).toBe('>=1.5.0');
		expect(manifest.overrides['bun-types']).toBe('~1.5.0');
		expect(dockerfile).toContain('bun install --frozen-lockfile --production');
		expect(dockerfile).toContain('ENV APP_ENV=production');
		// BuildKit flags secret-like ENV names; the app's defaults state AUTH_DEV_HEADERS instead.
		expect(dockerfile).not.toContain('AUTH_DEV_HEADERS');
		expect(dockerfile).toContain('USER bun');
		expect(dockerfile).toContain('    && mkdir -p storage && chown bun:bun storage\nUSER bun');
		expect(dockerfile).not.toContain('chown -R');
		expect(dockerfile).not.toContain('VOLUME');
		expect(dockerfile).not.toContain('HEALTHCHECK');
		expect(dockerfile).toContain('CMD ["bun", "./node_modules/.bin/strata", "start"]');
		expect(dockerfile).not.toContain('AS frontend');

		const ignore = await readFile(join(app, '.dockerignore'), 'utf8');

		expect(ignore.split('\n')).toEqual(
			expect.arrayContaining([
				'.env',
				'node_modules',
				'.git',
				'!.env.example',
				'storage',
				'tests',
				'docker',
				'.strata',
				'logs',
			]),
		);
		expect(ignore).not.toContain('frontend/dist');

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('## Deploy');
		expect(readme).toContain('docker build -t deploy-lite .');
		expect(readme).toContain('HTTP readiness on `/ready` and HTTP liveness on `/live`');
		expect(readme).toContain('Worker containers have no HTTP probe by default');
		expect(readme).toContain('docker run --rm --stop-timeout 35');
		expect(readme).toContain('Choose a stop timeout longer than `SHUTDOWN_TIMEOUT_MS`');
		expect(readme).not.toContain('mount a volume');
	});

	test('generated Git ignore rules protect dotenv variants and local runtime output', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['deploy-ignore', '--yes']);

		git(app, 'init', '--quiet');
		const cases = [
			'.env',
			'.env.local',
			'.env.production',
			'storage/uploads/image.jpg',
			'logs/runtime.log',
			'.env.example',
			'.strata/generator.json',
			// The kept placeholder reaches the repository, so a clone has storage/.
			'storage/.gitkeep',
		];

		const ignored = Bun.spawnSync(['git', 'check-ignore', '--stdin'], {
			cwd: app,
			env: gitEnvironment(process.env),
			stdin: Buffer.from(`${cases.join('\n')}\n`),
		});

		expect(ignored.exitCode).toBe(0);
		expect(ignored.stdout.toString().trim().split('\n')).toEqual(cases.slice(0, 5));
	});

	test('a refused demo seed prints one line, and the stack only with --verbose', async () => {
		const app = generateFromArgs(await tempDir(), ['seed-refusal', '--yes']);

		// The real seed() refuses production before touching the database; keep only that,
		// with the generated entrypoint that reports it.
		const generated = await readFile(join(app, 'src/db/seed.ts'), 'utf8');

		await writeFile(
			join(app, 'src/db/seed.ts'),
			`export async function seed() {\n  throw new Error("Demo seeding is disabled in production and staging.");\n}\n\n${generated.slice(generated.indexOf('if (import.meta.main)'))}`,
		);
		const quiet = Bun.spawnSync([process.execPath, 'src/db/seed.ts'], { cwd: app });

		expect(quiet.exitCode).toBe(1);
		expect(quiet.stderr.toString()).toBe('Demo seeding is disabled in production and staging.\n');
		expect(quiet.stdout.toString()).toBe('');
		const verbose = Bun.spawnSync([process.execPath, 'src/db/seed.ts', '--verbose'], { cwd: app });

		expect(verbose.exitCode).toBe(1);
		expect(verbose.stderr.toString()).toContain('at seed');
	});

	test('combined React app ships server pages without a client build or volume', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'deploy-react',
			'--frontend=react',
			'--auth=cookie-token',
			'--yes',
		]);

		const dockerfile = await readFile(join(app, 'Dockerfile'), 'utf8');

		expect(dockerfile).not.toContain('AS frontend');
		expect(dockerfile).not.toContain('frontend/dist');
		expect(dockerfile).not.toContain('VOLUME');
		expect(dockerfile).toContain('COPY . .');
		expect(await readFile(join(app, '.dockerignore'), 'utf8')).not.toContain('resources');

		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.engines.bun).toBe('>=1.5.0');
		expect(manifest.devDependencies['@types/bun']).toBe('~1.5.0');
		expect(manifest.overrides['bun-types']).toBe('~1.5.0');
		expect(manifest.dependencies.react).toBeDefined();
		expect(manifest.dependencies['react-dom']).toBeDefined();
		expect(existsSync(join(app, 'frontend'))).toBe(false);
		const renderer = await readFile(join(app, 'resources/js/render.tsx'), 'utf8');

		expect(renderer).toContain('from "react-dom/server"');
		const ignore = await readFile(join(app, '.dockerignore'), 'utf8');

		expect(ignore).toContain('node_modules');
		expect(ignore).not.toContain('frontend/dist');

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('resources/js/Pages/Home.tsx');
		expect(readme).not.toContain('mount a volume');
	});

	test('README production list covers APP_URL, proxies, CORS, and the health gate', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['prod-health', '--frontend=api', '--auth=cookie', '--yes']);

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('Set `APP_URL` to the public origin');
		expect(readme).toContain(
			'Browser forms are accepted from this origin in production, including behind a TLS-terminating proxy.',
		);
		expect(readme).toContain('set `TRUSTED_PROXIES` to its addresses or CIDR ranges');
		expect(readme).toContain('Cross-origin browser calls are off in production');
		expect(readme).toContain(
			'all migrations in the deployed code are recorded with their current checksums',
		);
		expect(readme).toContain('GET /ready` and `GET /health` return 503');
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('# TRUSTED_PROXIES=10.0.0.0/8');
		expect(env).toContain('TRUSTED_PROXY_HOPS=1');
		expect(env).not.toContain('TRUST_FORWARDED_FOR');
	});
});

test('React cookie apps retain HTML and JSON account contracts', async () => {
	const root = await tempDir();

	for (const auth of ['cookie', 'cookie-token']) {
		const app = generateFromArgs(root, [
			auth,
			'--frontend=react',
			`--auth=${auth}`,
			'--mfa',
			'--email-verification',
			'--yes',
		]);

		const source = await readAuthSources(app);

		for (const path of [
			'/login',
			'/register',
			'/account/mfa',
			'/api/v1/auth/register',
			'/api/v1/auth/confirm-password',
			'/api/v1/auth/mfa',
			'/api/v1/auth/verification-notification',
		]) {
			expect(source).toContain(`"${path}":`);
		}

		const docs = await readFile(join(app, 'README.md'), 'utf8');

		expect(docs).toContain('resources/js/Pages/Auth');
		expect(docs).toContain('JSON cookie account flows');
	}
});

test('every auth stack registers the published AuthManager without a guest-only provider', async () => {
	const root = await tempDir();

	for (const [name, ...flags] of [
		['auth-cookie', '--frontend=react'],
		['auth-cookie-token', '--frontend=react', '--api-tokens'],
		['auth-token', '--frontend=api'],
	]) {
		const app = generateFromArgs(root, [name ?? 'app', ...flags, '--yes']);

		const source = await readFile(join(app, 'src/bootstrap/auth.ts'), 'utf8');

		expect(source).not.toContain('createGuestServices');
		expect(source).not.toContain('new GuestGuard');
		expect(source).not.toContain('process.env');
		expect(source).not.toContain('class StarterAuthManager');
		expect(existsSync(join(app, 'src/http/controllers/AuthController.ts'))).toBe(true);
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

test('test database names are disjoint from app names and keep long names distinct', () => {
	const prefix = 'a'.repeat(58);

	const target = (name: string) => new URL(testDatabaseUrl(`postgres://app@localhost/${name}`));

	const database = target(`${prefix}_test`).pathname.slice(1);

	expect(database.length).toBeLessThanOrEqual(63);
	expect(database.startsWith('_')).toBe(true);
	expect(database).not.toBe(target(`${prefix}_prod`).pathname.slice(1));
	expect(target('shop').pathname).not.toBe('/shop_test');
});
