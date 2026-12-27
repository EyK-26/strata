import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../../packages/create-strata/src/flags.ts';
import {
	generateProject,
	printNextSteps,
	resolveProjectTarget,
	resolveTemplateRoot,
} from '../../../packages/create-strata/src/generate.ts';
import { testDatabaseUrl } from '../../../packages/create-strata/src/renderEnvironment.ts';
import { gitEnvironment } from '../../../scripts/git-environment.ts';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory.ts';
import { git } from '../../helpers/git.ts';
import { publicAuthFlags } from '../../helpers/starterFixture.ts';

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
	const flags = parseFlags(argv);

	const name = flags.directory ?? 'app';

	generateProject({
		projectName: name,
		targetDir: join(directory, name),
		flags: flags,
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

		const app = generateFromArgs(root, ['pg-text', '--frontend=react', '--api-tokens', '--yes']);

		const migrate = await readFile(join(app, 'src/db/migrations/0002_account_schema.ts'), 'utf8');

		expect(migrate).toContain('createAccountSchemaMigration');

		const schema = await readFile(
			join(import.meta.dir, '../../../src/bootstrap/auth/accountSchema.ts'),
			'utf8',
		);

		expect(schema).toContain('email TEXT NOT NULL UNIQUE');
		expect(schema).not.toContain('VARCHAR(255)');
	});
});

describe('database name resolution', () => {
	test('no layer combination renames the database to a _test suffix', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['acme-postgres', '--yes']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		// Only the dedicated test URLs name the _test database; the app's own never do.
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

		// The override is discoverable from the app itself, not only from source.
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('# APP_DATABASE_URL=');
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('APP_DATABASE_URL');
	});
});

describe('server-rendered React wiring', () => {
	test('React renders inside the app without a client package or build step', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['react-app', '--frontend=react', '--yes']);

		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.dependencies.react).toBeDefined();
		expect(manifest.dependencies['react-dom']).toBeDefined();
		expect(await readFile(join(app, 'src/app.ts'), 'utf8')).toContain('frontend: "react",');
		expect(existsSync(join(app, 'resources/js/pages/home.tsx'))).toBe(true);
	});

	test('API apps have no React pages or frontend scripts', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['api-app', '--frontend=api', '--yes']);

		expect(existsSync(join(app, 'resources'))).toBe(false);
	});
});

describe('generated login defaults', () => {
	test('public auth pages never embed development credentials', async () => {
		const root = await tempDir();

		for (const auth of ['cookie', 'cookie-token'] as const) {
			const app = generateFromArgs(root, [`login-${auth}`, ...publicAuthFlags(auth), '--yes']);

			const publicPages = [
				await readFile(join(app, 'resources/js/pages/home.tsx'), 'utf8'),
				await readFile(join(app, 'resources/js/layout.tsx'), 'utf8'),
			];

			const login = await readFile(join(app, 'resources/js/pages/auth/login.tsx'), 'utf8');

			publicPages.push(login);
			expect(login).toContain('autoComplete="username"');
			expect(login).toContain('autoComplete="current-password"');
			expect(login).not.toContain('export const hydrate');
			expect(login).not.toContain('defaultValue=');

			for (const page of publicPages) {
				expect(page).not.toContain('StrataDemo!ChangeMe');
				expect(page).not.toContain('demo@example.com');
				expect(page).not.toContain('admin@example.test');
			}

			const readme = await readFile(join(app, 'README.md'), 'utf8');

			const runInstructions = readme.split('## Run it')[1]?.split('Open http://localhost:3000')[0];

			expect(runInstructions).toContain('bun run db:migrate');
			expect(runInstructions).not.toContain('bun run db:seed');
			expect(readme).toContain('create the local member `demo@example.com`');
			expect(readme).toContain('bun run db:seed');
		}
	});
});

describe('generated API docs', () => {
	test('CLI points RLS users to workspace setup before starting the server', () => {
		const flags = parseFlags(['first-run', '--tenancy=rls', '--yes']);

		const log = spyOn(console, 'log').mockImplementation(() => undefined);

		try {
			printNextSteps('first-run', decide(flags));

			const steps = log.mock.calls.flat().join('\n');

			expect(steps).toMatch(/db:migrate.*Initializes workspace 1.*bun run dev/s);
			expect(steps).not.toContain('create workspace 1 as shown');
		} finally {
			log.mockRestore();
		}
	});

	for (const frontend of ['react', 'api'] as const) {
		test(`${frontend} RLS setup creates only the default workspace after migration`, async () => {
			const root = await tempDir();

			const app = generateFromArgs(root, [
				'first-run',
				`--frontend=${frontend}`,
				'--tenancy=rls',
				'--yes',
			]);

			const readme = await readFile(join(app, 'README.md'), 'utf8');

			const run = readme.split('## Run it')[1]?.split('## A first resource')[0] ?? '';

			const http = readme.split('## Test')[1]?.split('## OpenAPI')[0] ?? '';

			const bootstrap = await readFile(join(app, 'src/app.ts'), 'utf8');

			expect(run).toContain('docker compose up -d --wait');
			expect(run).toContain('bun install\nbun strata env:init');
			expect(run).toContain('bun run db:migrate\nbun run dev');
			expect(run).toContain('creates the default workspace (ID 1)');
			expect(run).not.toContain('bun -');
			expect(run).not.toContain('db:seed');
			expect(readme).toContain('bun strata workspace:create approved-slug');
			expect(bootstrap).toContain('tenancy: "rls",');
			expect(http).toContain('bun run db:migrate:test');
			expect(http).toContain('creates workspace 1');
			expect(http).not.toContain('INSERT INTO tenant');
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

	test('an API README shows bearer sign-in without browser instructions', async () => {
		const app = generateFromArgs(await tempDir(), ['docs-tok', '--frontend=api', '--yes']);

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).not.toContain('Origin: http://localhost:3000');
		expect(readme).not.toContain('CSRF_TARGET_ORIGIN');
		expect(readme).not.toContain('X-CSRF-Token');
		expect(readme).toContain('account mail is printed in the server log with its link');
	});

	test('a React app serves the account pages and the JSON account routes', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['cookie-contract', '--yes']);

		const routes = await generatedRouteInventory(['--frontend=react']);

		const paths = new Set(Object.keys(routes).map((key) => key.split(' ')[0]));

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
			expect(paths).toContain(`/api/v1/auth/${path}`);
		}

		expect(readme).toContain('resources/js/pages/auth');

		for (const path of ['/login', '/register', '/account/mfa']) {
			expect(paths).toContain(path);
		}

		expect(routes['/api/v1/auth/mfa POST']).toMatchObject({
			options: { auth: 'verified', passwordConfirm: true, identity: true },
		});
	});
});

describe('production defaults', () => {
	test('boot does not migrate when APP_ENV=production', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['prod', '--yes']);

		const definition = await readFile(join(app, 'src/app.ts'), 'utf8');

		// Booting never migrates unless asked, and the definition cannot ask.
		expect(definition).toContain('defineApplication({');
		expect(definition).not.toContain('migrate');
	});

	test('HTML apps explain their environment and where to map tenant hosts', async () => {
		const root = await tempDir();

		const html = generateFromArgs(root, ['pr-html', '--frontend=react', '--yes']);

		const env = await readFile(join(html, '.env.example'), 'utf8');

		const readme = await readFile(join(html, 'README.md'), 'utf8');

		expect(env).toContain('TENANT_DEV_HEADERS=false');
		expect(env).not.toContain('# GITHUB_CLIENT_ID=');
		expect(env).not.toContain('# STRIPE_WEBHOOK_SECRET=');
		expect(env).not.toContain('# WEBHOOK_ALLOW_PRIVATE=true');
		// Only a tenancy app has a host resolver to configure.
		expect(readme).not.toContain('createPublicTenancy');
		expect(readme).toContain('TENANT_DEV_HEADERS=false');

		const rls = generateFromArgs(root, ['pr-rls', '--frontend=react', '--tenancy=rls', '--yes']);

		const rlsReadme = await readFile(join(rls, 'README.md'), 'utf8');

		// Guests on any host but APP_URL's answer 403 in production: say where to map hosts.
		expect(rlsReadme).toContain(
			'Guest pages run in workspace 1 on the `APP_URL` host; a guest request for any other hostname answers 403',
		);
		expect(rlsReadme).toContain('tenants.publicHost');
	});

	test('api apps ship the production-safe default', async () => {
		const root = await tempDir();

		const api = generateFromArgs(root, ['pr-api', '--frontend=api', '--yes']);

		const env = await readFile(join(api, '.env.example'), 'utf8');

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

		const app = generateFromArgs(root, ['deploy-lite', '--frontend=react', '--yes']);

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

	test('generated formatting leaves the SDK alone and type-checking knows the newest library', async () => {
		const app = generateFromArgs(await tempDir(), ['sdk-format', '--yes']);

		await Bun.write(join(app, 'sdk/typescript/client.ts'), 'export const  a = {b:1}\n');
		await Bun.write(join(app, 'src/unformatted.ts'), 'export const  a = {b:1}\n');
		// A folder of the application that only shares the name is formatted.
		await Bun.write(join(app, 'src/sdk/own.ts'), 'export const  a = {b:1}\n');

		const listed = Bun.spawnSync([process.execPath, 'fmt', '--list-files'], { cwd: app });

		expect(listed.stdout.toString()).toContain('unformatted.ts');
		expect(listed.stdout.toString()).toContain('own.ts');
		expect(listed.stdout.toString()).not.toContain('client.ts');

		const config = await Bun.file(join(app, 'tsconfig.json')).json();

		await Bun.write(
			join(app, 'probe/newest.ts'),
			'export const at = Temporal.Now.instant();\nexport const sorted = [2, 1].toSorted();\n',
		);
		await Bun.write(
			join(app, 'probe/tsconfig.json'),
			JSON.stringify({
				compilerOptions: { ...config.compilerOptions, types: [] },
				include: ['newest.ts'],
			}),
		);
		const compiled = Bun.spawnSync(
			[join(import.meta.dir, '../../../node_modules/.bin/tsc'), '-p', 'probe'],
			{ cwd: app },
		);

		expect(compiled.stdout.toString()).toBe('');
		expect(compiled.exitCode).toBe(0);
	});

	test('combined React app ships server pages without a client build or volume', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'deploy-react',
			'--frontend=react',
			'--api-tokens',
			'--yes',
		]);

		const dockerfile = await readFile(join(app, 'Dockerfile'), 'utf8');

		expect(dockerfile).not.toContain('VOLUME');
		expect(dockerfile).toContain('COPY . .');
		expect(await readFile(join(app, '.dockerignore'), 'utf8')).not.toContain('resources');

		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.engines.bun).toBe('>=1.5.0');
		expect(manifest.devDependencies['@types/bun']).toBe('~1.5.0');
		expect(manifest.overrides['bun-types']).toBe('~1.5.0');
		expect(manifest.dependencies.react).toBeDefined();
		expect(manifest.dependencies['react-dom']).toBeDefined();
		expect(dockerfile).toContain('RUN bun ./node_modules/.bin/strata build');
		const ignore = await readFile(join(app, '.dockerignore'), 'utf8');

		expect(ignore).toContain('node_modules');

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('resources/js/pages/home.tsx');
		expect(readme).not.toContain('mount a volume');
	});

	test('README production list covers APP_URL, proxies, CORS, and the health gate', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['prod-health', '--yes']);

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('Set `APP_URL` to the public origin');
		expect(readme).toContain(
			'Browser forms are accepted from this origin in production, including behind a TLS-terminating proxy.',
		);
		expect(readme).toContain('`TRUSTED_PROXIES` behind a proxy');
		expect(readme).toContain('`CORS_ALLOWED_ORIGINS` for cross-origin browsers');
		expect(readme).toContain('all migrations in the deployed code are recorded');
		expect(readme).toContain('GET /ready` and `GET /health` return 503');
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('# TRUSTED_PROXIES=10.0.0.0/8');
		expect(env).toContain('TRUSTED_PROXY_HOPS=1');
	});
});

test('React cookie apps retain HTML and JSON account contracts', async () => {
	const root = await tempDir();

	for (const auth of ['cookie', 'cookie-token'] as const) {
		const flags = publicAuthFlags(auth);

		const app = generateFromArgs(root, [auth, ...flags, '--yes']);

		const paths = new Set(
			Object.keys(await generatedRouteInventory(flags)).map((key) => key.split(' ')[0]),
		);

		for (const path of [
			'/login',
			'/register',
			'/account/mfa',
			'/api/v1/auth/register',
			'/api/v1/auth/confirm-password',
			'/api/v1/auth/mfa',
			'/api/v1/auth/verification-notification',
		]) {
			expect(paths).toContain(path);
		}

		const docs = await readFile(join(app, 'README.md'), 'utf8');

		expect(docs).toContain('resources/js/pages/auth');
	}
}, 60_000);

test('every auth stack registers the published AuthManager without a guest-only provider', async () => {
	const root = await tempDir();

	for (const [name, ...flags] of [
		['auth-cookie', '--frontend=react'],
		['auth-cookie-token', '--frontend=react', '--api-tokens'],
		['auth-token', '--frontend=api'],
	]) {
		const app = generateFromArgs(root, [name ?? 'app', ...flags, '--yes']);

		const source = await readFile(join(app, 'src/config/auth.ts'), 'utf8');

		expect(source).toContain('export default defineAuth({');
		expect(source).toContain('model: User');
		expect(source).not.toContain('process.env');
	}
});

test('test database names are disjoint from app names and keep long names distinct', () => {
	const prefix = 'a'.repeat(58);

	const target = (name: string) => new URL(testDatabaseUrl(`postgres://app@localhost/${name}`));

	const database = target(`${prefix}_test`).pathname.slice(1);

	expect(database.length).toBeLessThanOrEqual(63);
	expect(database.startsWith('_')).toBe(true);
	expect(database).not.toBe(target(`${prefix}_prod`).pathname.slice(1));
	expect(target('shop').pathname).not.toBe('/shop_test');
});
