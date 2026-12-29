import { exampleAppFlags } from '../../../scripts/exampleApps.ts';
import { loadGeneratedApp } from '../../../scripts/generated-app';
import { installOnCheckout } from '../../helpers/checkoutFramework';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';
import { seedGeneratedApp } from '../../helpers/seedGeneratedApp';
import { publicAuthFlags } from '../../helpers/starterFixture';

function requiredServer<T>(server: T | undefined): T {
	if (!server) {
		throw new Error('Expected application-owned HTTP server');
	}

	return server;
}

import type { ExecutionPersistence, PersistenceInvocation } from '#core/contracts/persistence';
import type { DatabaseSession } from '#core/database/session';

type FixtureRun = <T>(work: (database: DatabaseSession) => Promise<T>) => Promise<T>;

function fixtureRun(boot: { invoke: PersistenceInvocation }): FixtureRun {
	return (work) =>
		boot.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'generated-test-fixture' } },
			({ database }) => work(database),
		);
}

function executeFixture(run: FixtureRun, text: string, params: readonly unknown[] = []) {
	return run((database) => database.execute({ text, params }));
}

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import { authLabel, decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags, usage } from '../../../packages/create-strata/src/flags.ts';
import {
	generateProject,
	resolveTemplateRoot,
	runCreateStrata,
} from '../../../packages/create-strata/src/generate.ts';
import { collectSpawnOutput } from '../../../scripts/bun-test-output.ts';
import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema.ts';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { bootstrapOnFreePort } from '../../helpers/freePort.ts';
import { generatedRouteInventory } from '../../helpers/generatedRouteInventory.ts';
import { waitForHealthDegradation } from '../../helpers/healthProbeExpiry';
import {
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	type IsolatedPostgres,
} from '../../helpers/isolatedPostgres';
import { isolatedRuntimeEnvironment } from '../../helpers/isolatedRuntimeEnvironment';
import { repoRoot } from '../../unit/cli/helpers';

const tempDirectories: string[] = [];

const databases: IsolatedPostgres[] = [];

/** A throwaway PostgreSQL database for one generated app, dropped after the test. */
async function isolatedDatabaseUrl(): Promise<string> {
	const database = await createIsolatedPostgres('starter_generate');

	databases.push(database);

	return database.url;
}

const ENV_KEYS = [
	'APP_DATABASE_URL',
	'MIGRATION_DATABASE_URL',
	'KMS_ENCRYPTION_KEYRING',
	'DATABASE_URL',
	'APP_URL',
	'APP_ENV',
	'FRONTEND_MODE',
	'AUTH_DEV_HEADERS',
	'SESSION_SECRET',
	'SIGNED_URL_SECRET',
	'TOKEN_HASH_PEPPER',
	'CACHE_DRIVER',
	'QUEUE_DRIVER',
	'MAIL_DRIVER',
	'METRICS_TOKEN',
	'OIDC_ISSUER',
	'OIDC_CLIENT_ID',
	'OIDC_CLIENT_SECRET',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreRuntime(): void {
	for (const key of ENV_KEYS) {
		const value = originalEnv[key];

		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
}

afterEach(async () => {
	process.chdir(repoRoot);
	restoreRuntime();
	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();

		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	}

	for (const database of databases.splice(0)) {
		await database.drop();
	}
});

async function tempDir(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-starter-'));

	tempDirectories.push(directory);

	return directory;
}

/** Security workflows and explicit route wrappers are emitted into their app-owned files. */
/** The SQL the framework's account schema runs, whichever capabilities are selected. */
async function accountSchemaSql(rls: boolean): Promise<string> {
	const statements: string[] = [];

	const db = { unsafe: async (sql: string) => statements.push(sql) && [] };

	await createAccountSchemaMigration('0001_account_schema', { rls }).up(db as never);

	return statements.join('\n');
}

function routePaths(routes: Record<string, unknown>): Set<string> {
	return new Set(Object.keys(routes).map((key) => key.split(' ')[0] ?? ''));
}

function generateFromArgs(directory: string, argv: string[]): string {
	const flags = parseFlags(argv);

	const name = flags.directory ?? 'app';

	generateProject({
		projectName: name,
		targetDir: join(directory, name),
		flags,
		templateRoot: resolveTemplateRoot(),
	});

	return join(directory, name);
}

for (const workspaces of [false, true]) {
	test(`test migrations and HTTP tests isolate development data ${workspaces ? 'with' : 'without'} workspaces`, async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			`isolation-${workspaces}`,
			'--frontend=api',
			...(workspaces ? ['--workspaces'] : []),
			'--yes',
		]);

		await installOnCheckout(app);

		const [developmentDatabase, testDatabase] = await createIsolatedPostgresDatabases([
			'starter_development',
			'starter_migration',
		]);

		const { url: developmentUrl } = developmentDatabase;

		const { url: testUrl } = testDatabase;

		const development = new SQL(postgresUrlOptions(developmentUrl));

		const testing = new SQL(postgresUrlOptions(testUrl));

		const runtime = new URL(testUrl);

		const devRuntime = new URL(developmentUrl);

		runtime.username = `isolated_${crypto.randomUUID().replaceAll('-', '')}`;
		runtime.password = crypto.randomUUID();
		devRuntime.username = runtime.username;
		devRuntime.password = runtime.password;

		const operations = new URL(testUrl);

		operations.username = `isolated_ops_${crypto.randomUUID().replaceAll('-', '')}`;
		operations.password = crypto.randomUUID();

		const environment = {
			APP_ENV: 'development',
			NODE_ENV: 'development',
			PATH: process.env.PATH,
			DATABASE_URL: developmentUrl,
			APP_DATABASE_URL: devRuntime.href,
			MIGRATION_DATABASE_URL: developmentUrl,
			TEST_DATABASE_URL: runtime.href,
			TEST_OPERATIONS_DATABASE_URL: workspaces ? operations.href : undefined,
			TEST_MIGRATION_DATABASE_URL: testUrl,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			SESSION_SECRET: 'isolation-test-session-secret',
			TOKEN_HASH_PEPPER: 'isolation-test-token-hash-pepper',
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			// The driver must use the URL's database even with hostile ambient PostgreSQL settings.
			PGDATABASE: devRuntime.pathname.slice(1),
			PG_DATABASE: devRuntime.pathname.slice(1),
		};

		async function run(args: string[], overrides: Record<string, string | undefined> = {}) {
			return collectSpawnOutput(
				Bun.spawn([process.execPath, '--no-env-file', ...args], {
					cwd: app,
					env: { ...environment, ...overrides },
					stdout: 'pipe',
					stderr: 'pipe',
				}),
			);
		}

		async function verifyDevelopment() {
			expect(await development.unsafe('SELECT witness FROM isolation_sentinel')).toEqual([
				{ witness: 'keep' },
			]);
			expect(
				await development.unsafe("SELECT tablename FROM pg_tables WHERE schemaname = 'public'"),
			).toEqual([{ tablename: 'isolation_sentinel' }]);
		}

		try {
			if (!workspaces) {
				await development.unsafe(
					`CREATE ROLE "${runtime.username}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${runtime.password}'`,
				);
			}

			await development.unsafe('CREATE TABLE isolation_sentinel (witness text NOT NULL)');
			await development.unsafe("INSERT INTO isolation_sentinel VALUES ('keep')");

			const args = ['node_modules/.bin/strata', 'migrate', '--test'];

			// A process that declares production never takes --test.
			const production = await run(args, { NODE_ENV: 'production' });

			expect(production.exitCode).toBe(1);
			expect(production.output).toContain('--test is refused');
			await verifyDevelopment();

			const denied = await run(args, {
				TEST_DATABASE_URL: devRuntime.href.replace('localhost:', '127.0.0.1:'),
				TEST_MIGRATION_DATABASE_URL: developmentUrl.replace('localhost:', '127.0.0.1:'),
				TEST_OPERATIONS_DATABASE_URL: undefined,
			});

			expect(denied.exitCode).toBe(1);
			expect(denied.output).toContain('separate from DATABASE_URL');
			await verifyDevelopment();

			const migrated = await run(args);

			expect(migrated.exitCode, migrated.output).toBe(0);
			expect(await testing.unsafe('SELECT id FROM users')).toEqual([]);
			await verifyDevelopment();

			const seeded = await run([...args, '--seed']);

			expect(seeded.exitCode, seeded.output).toBe(0);
			expect(await testing.unsafe('SELECT name, is_admin FROM users ORDER BY name')).toEqual([
				{ name: 'Demo User', is_admin: false },
			]);
			await verifyDevelopment();

			// The tests copy the test database, which nothing else may be connected to.
			await testing.close();
			const tested = await run(['test', '--timeout=120000']);

			expect(tested.exitCode, tested.output).toBe(0);
			expect(tested.output).toContain('(pass) a user signs in with an email and a password');
			await verifyDevelopment();
		} finally {
			const control = new SQL(postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''));

			try {
				await Promise.all([development.close(), testing.close()]);

				await Promise.all([developmentDatabase.drop(), testDatabase.drop()]);

				await control.unsafe(`DROP ROLE IF EXISTS "${runtime.username}", "${operations.username}"`);
			} finally {
				await control.close();
			}
		}
	});
}

describe('create-strata generate', () => {
	test('each auth choice selects its guards, pages and secrets', async () => {
		const root = await tempDir();

		for (const auth of ['cookie', 'token', 'cookie-token'] as const) {
			const app = generateFromArgs(root, [`minimal-${auth}`, ...publicAuthFlags(auth), '--yes']);

			expect(existsSync(join(app, 'src/models/User.ts'))).toBe(true);
			const config = await readFile(join(app, 'src/config/auth.ts'), 'utf8');

			expect(config.includes('"session"')).toBe(auth.includes('cookie'));
			expect(config.includes('"api"')).toBe(auth.includes('token'));
			expect(existsSync(join(app, 'resources/js/pages/home.tsx'))).toBe(auth !== 'token');
			expect(existsSync(join(app, 'resources/js/pages/auth/login.tsx'))).toBe(auth !== 'token');
			const environment = await readFile(join(app, '.env.example'), 'utf8');

			expect(environment.includes('\nSESSION_SECRET=')).toBe(auth.includes('cookie'));
			expect(environment).not.toContain('\nCSRF_SECRET=');
		}
	});

	test('default React app serves HTML and JSON cookie accounts', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['default-react', '--yes']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('SESSION_SECRET=');
		const paths = routePaths(await generatedRouteInventory([]));

		for (const path of ['/login', '/register', '/api/v1/auth/register', '/api/v1/auth/login']) {
			expect(paths).toContain(path);
		}

		for (const path of [
			'resources/js/pages/home.tsx',
			'resources/js/pages/auth/login.tsx',
			'resources/js/layout.tsx',
			'src/models/User.ts',
		]) {
			expect(existsSync(join(app, path))).toBe(true);
		}

		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.dependencies.react).toBeDefined();
		expect(manifest.dependencies['react-dom']).toBeDefined();
	});

	test('the API starter names no option it did not select', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['hobby-app', '--frontend=api', '--yes']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toMatch(
			/^DATABASE_URL=postgresql:\/\/strata_app:dev-strata-app-change-me@localhost:5432\/hobby_app$/m,
		);
		expect(env).toContain('AUTH_DEV_HEADERS=false');
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).not.toContain('—');
		expect(readme).toContain('docs/README.md');
		expect(readme).toContain('openapi:generate');
		expect(readme).toContain('openapi:check');

		const bootstrap = await readFile(join(app, 'src/app.ts'), 'utf8');

		expect(bootstrap).toContain('from "@getstrata/framework/application"');
		expect(bootstrap).toContain('defineApplication({');
		// An API application without workspaces or metrics names none of them.
		expect(bootstrap).not.toContain('frontend:');
		expect(bootstrap).not.toContain('workspaces:');
		expect(bootstrap).not.toContain('metrics:');
		expect(await readFile(join(app, 'src/config/auth.ts'), 'utf8')).toContain('guards: ["api"]');
		expect(bootstrap).toContain('auth,');
		expect(readme).not.toContain('GET /metrics');

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
			scripts: Record<string, string>;
		};

		expect(pkg.dependencies['@getstrata/framework']).toBe('17.0.0');
		expect(pkg.scripts.dev).toBe('strata dev');
		expect(pkg.scripts['queue:work']).toBeUndefined();

		expect(readme).toMatch(/Strata app generated by `create-strata` \d+\.\d+\.\d+\./);

		expect(existsSync(join(app, 'src/models/User.ts'))).toBe(true);

		expect(await readFile(join(app, 'src/db/migrations/0001_framework.ts'), 'utf8')).toContain(
			'createFrameworkSchemaMigration("0001_framework", { rls: false })',
		);

		const healthBootstrap = await readFile(join(app, 'src/app.ts'), 'utf8');

		expect(readme).toContain('until all migrations in the deployed code are recorded');
		expect(healthBootstrap).toContain('routes: { api: apiRoutes },');
	});

	test('Redis and SMTP selections add their Compose services and settings', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'ent-app',
			'--frontend=react',
			'--api-tokens',
			'--cache=redis',
			'--queue=redis',
			'--mail=smtp',
			'--yes',
		]);

		const compose = await readFile(join(app, 'docker-compose.yml'), 'utf8');

		expect(compose).toContain('postgres:');
		expect(compose).toContain('redis:');
		expect(compose).toContain('mailpit:');
		expect(compose).toContain(`"127.0.0.1:\${POSTGRES_PORT:-5432}:5432"`);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('strata_app');

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain(
			'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/ent_app',
		);
		expect(env).toContain('NOSUPERUSER NOBYPASSRLS');
		expect(env).toContain('MAIL_TIMEOUT_MS=10000');
		expect(env).toContain('MAIL_SECURE=false');
		const { resolveSmtpConfig } = await import('#core/mail/mailer');

		const productionMail = {
			APP_ENV: 'production',
			MAIL_HOST: 'smtp.example.test',
			MAIL_FROM: 'noreply@example.test',
		};

		// With neither implicit TLS nor the local plaintext exception, SMTP requires STARTTLS.
		expect(resolveSmtpConfig(productionMail)).toMatchObject({
			port: 587,
			secure: false,
			allowInsecureLocal: false,
		});
		expect(() =>
			resolveSmtpConfig({ ...productionMail, MAIL_ALLOW_INSECURE_LOCAL: 'true' }),
		).toThrow('MAIL_ALLOW_INSECURE_LOCAL is not allowed in production.');
		expect(env).toContain('MAIL_ALLOW_INSECURE_LOCAL=true');
		expect(existsSync(join(app, 'resources/js/pages/auth/login.tsx'))).toBe(true);
		expect(existsSync(join(app, 'resources/js/pages/auth/register.tsx'))).toBe(true);
		expect(existsSync(join(app, 'resources/js/pages/auth/forgot-password.tsx'))).toBe(true);
		const css = await readFile(join(app, 'public/assets/site.css'), 'utf8');

		expect(css).toContain('--accent');

		expect(await readFile(join(app, 'src/config/auth.ts'), 'utf8')).toContain(
			'guards: ["api","session"]',
		);
	});

	test('example app maps retain distinct React hobby, team and enterprise capabilities', () => {
		for (const id of ['strata-hobby', 'strata-team', 'strata-enterprise'] as const) {
			expect(decide(exampleAppFlags(id)).react).toBe(true);
		}

		const enterprise = decide(exampleAppFlags('strata-enterprise'));

		expect(enterprise.workspaces).toBe(true);
		expect(authLabel(enterprise)).toBe('cookie-token');
	});

	test('--workspaces writes a workspace table', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['workspace-rls', '--workspaces', '--yes']);

		expect(await readFile(join(app, 'src/db/migrations/0002_account_schema.ts'), 'utf8')).toContain(
			'rls: true',
		);
		const schema = await accountSchemaSql(true);

		expect(schema).toContain('CREATE TABLE workspaces');
		expect(schema).toContain('workspace_id');

		expect(await readFile(join(app, 'src/app.ts'), 'utf8')).toContain('workspaces: true,');
	});

	test('postgres rls writes a workspace table and keeps the database name from DATABASE_URL', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'acme',
			'--frontend=react',
			'--api-tokens',
			'--workspaces',
			'--saml',
			'--yes',
		]);

		const schema = await accountSchemaSql(true);

		expect(schema).toContain('CREATE TABLE workspaces');
		expect(schema).toContain('ALTER TABLE users FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('ALTER TABLE sessions FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('ALTER TABLE api_tokens FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('PRIMARY KEY (workspace_id, user_id)');
		expect(schema).toContain('LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$');
		expect(schema).toContain('REFERENCES workspace_memberships (workspace_id, user_id)');
		expect(schema).toContain('ALTER TABLE auth_one_time_tokens FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('auth_saml_assertions');
		const routes = await generatedRouteInventory([
			'--frontend=react',
			'--api-tokens',
			'--workspaces',
			'--saml',
		]);

		expect(routes['/auth/saml/acs POST']).toMatchObject({
			options: { identity: true, csrf: 'exempt' },
			openApi: { summary: 'Complete SAML sign-in' },
		});
		const definition = await readFile(join(app, 'src/app.ts'), 'utf8');

		expect(definition).toContain('  runtimeGrants,\n');
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('/acme');
		expect(env).toMatch(
			/^DATABASE_URL=postgresql:\/\/strata_app:dev-strata-app-change-me@localhost:5432\/acme$/m,
		);
		expect(env).not.toMatch(/^DATABASE_URL=postgresql:\/\/postgres:/m);
		expect(env).toContain(
			'MIGRATION_DATABASE_URL=postgresql://postgres:dev-postgres-change-me@localhost:5432/acme',
		);
		// Only the explicit TEST_* settings name the test database.
		expect(
			env
				.split('\n')
				.filter((line) => /\/_strata_acme_[0-9a-f]{12}_test$/.test(line))
				.map((line) => line.slice(0, line.indexOf('='))),
		).toEqual(['TEST_DATABASE_URL', 'TEST_MIGRATION_DATABASE_URL', 'TEST_OPERATIONS_DATABASE_URL']);
		// With workspaces, migrations grant the runtime role what src/db/runtimeGrants.ts declares.
		expect(await readFile(join(app, 'src/app.ts'), 'utf8')).toContain('  runtimeGrants,\n');
	});

	test('an app with workspaces serves as the runtime role and probes its migrations', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'acme-docker',
			'--frontend=react',
			'--workspaces',
			'--yes',
		]);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toMatch(
			/^DATABASE_URL=postgresql:\/\/strata_app:dev-strata-app-change-me@localhost:5432\/acme_docker$/m,
		);
		expect(env).not.toMatch(/^DATABASE_URL=postgresql:\/\/postgres:/m);
		expect(await readFile(join(app, 'src/routes/web.ts'), 'utf8')).not.toContain('/health');
		const healthBootstrap = await readFile(join(app, 'src/app.ts'), 'utf8');

		expect(await readFile(join(app, 'README.md'), 'utf8')).toContain(
			'until all migrations in the deployed code are recorded',
		);
		expect(healthBootstrap).toContain('routes: { api: apiRoutes, web: webRoutes },');
	});

	test('cookie extras write MFA schema, verify views, and a SCIM module', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['extras-app', '--frontend=react', '--scim', '--yes']);

		const schema = await accountSchemaSql(false);

		expect(schema).toContain('mfa_secret');
		expect(schema).toContain('mfa_enabled');
		expect(existsSync(join(app, 'resources/js/pages/auth/mfa-challenge.tsx'))).toBe(true);
		expect(existsSync(join(app, 'resources/js/pages/auth/verify-email.tsx'))).toBe(true);
		const routes = await generatedRouteInventory(['--scim']);

		expect(routes['/scim/v2/Users GET']).toMatchObject({ options: { csrf: 'exempt' } });
		expect(routes['/api/v1/auth/mfa POST']).toMatchObject({
			options: { auth: 'verified', passwordConfirm: true, identity: true },
		});
		expect(routes['/reset-password GET']).toMatchObject({
			options: { surface: 'web', signed: true, identity: true },
		});
		expect(routes['/reset-password POST']).toMatchObject({
			options: { surface: 'web', signed: ['/reset-password'], identity: true },
		});

		for (const path of ['/register', '/forgot-password', '/email/verify', '/login/mfa']) {
			expect(routePaths(routes)).toContain(path);
		}

		expect(await readFile(join(app, 'src/app.ts'), 'utf8')).not.toContain('metrics:');
	});

	test('generated SCIM, auth, and seed use User and ApiToken models', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'model-app',
			'--frontend=react',
			'--api-tokens',
			'--workspaces',
			'--scim',
			'--yes',
		]);

		const schema = await accountSchemaSql(true);

		expect(schema).toContain('CREATE TABLE auth_scim_profiles');
		expect(schema).toContain('FORCE ROW LEVEL SECURITY');

		const composition = await readFile(join(app, 'src/app.ts'), 'utf8');

		expect(composition).toContain('import auth from "./config/auth.ts";');
		const seed = await readFile(join(app, 'src/db/seed.ts'), 'utf8');

		expect(seed).toContain('await accounts.create({');
		expect(seed).not.toContain('INSERT INTO users');

		const userModel = await readFile(join(app, 'src/models/User.ts'), 'utf8');

		expect(userModel).toContain('class User extends defineAccountModel(');
	});

	test('metrics extra writes GET /metrics and a token', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['metrics-app', '--metrics', '--yes']);

		expect(await readFile(join(app, 'src/app.ts'), 'utf8')).toContain('  metrics: true,\n');
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('METRICS_TOKEN=dev-metrics-token-change-me');
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('GET /metrics');
	});

	test('token API apps write JSON register and password reset', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['token-app', '--frontend=api', '--yes']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('TOKEN_HASH_PEPPER=');
		expect(env).not.toContain('AUTH_DEV_HEADERS=true');
		expect(env).not.toContain('SESSION_SECRET=');

		const routes = await generatedRouteInventory(['--frontend=api']);

		expect(routes['/api/v1/auth/forgot-password POST']).toBeDefined();
		expect(routes['/api/v1/auth/register POST']).toBeDefined();
		expect(routes['/api/v1/auth/reset-password POST']).toMatchObject({
			options: { identity: true },
			openApi: { summary: 'Complete a password reset' },
		});
		expect(existsSync(join(app, 'resources/js/pages/auth/login.tsx'))).toBe(false);
	});

	test('refuses an existing directory', async () => {
		const root = await tempDir();

		generateFromArgs(root, ['taken', '--yes']);
		expect(() => generateFromArgs(root, ['taken', '--yes'])).toThrow(/already exists/);
	});
});

describe('create-strata entry in process', () => {
	async function run(argv: string[], cwd: string) {
		const logs: string[] = [];

		const errors: string[] = [];

		const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			logs.push(args.join(' '));
		});

		const error = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			errors.push(args.join(' '));
		});

		try {
			return { code: await runCreateStrata(argv, cwd), logs, errors };
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	}

	test('accepts every option its help documents and ignores empty arguments', () => {
		const documented = new Set(
			[...usage().matchAll(/(?<![\w-])(--?[a-z][a-z-]*)/g)].map(([, option]) => option ?? ''),
		);

		expect(documented.size).toBeGreaterThan(18);

		for (const option of documented) {
			let message = '';

			try {
				parseFlags(['', option]);
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}

			expect(message, option).not.toContain('Unknown option');
		}

		expect(parseFlags(['', '-h']).help).toBe(true);
	});

	test('prints help and exits 0', async () => {
		const result = await run(['--help'], await tempDir());

		expect(result.code).toBe(0);
		expect(result.logs).toEqual([usage()]);
	});

	test('creates a project and prints the Compose next step', async () => {
		const root = await tempDir();

		const result = await run(['ui-app', '--yes'], root);

		expect(result.errors).toEqual([]);
		expect(result.code).toBe(0);
		expect(existsSync(join(root, 'ui-app/src/app.ts'))).toBe(true);
		expect(result.logs).toContain('  cd ui-app');
		expect(result.logs.some((line) => line.trim().startsWith('docker compose'))).toBe(true);
	});

	test('exits 1 with the reason when the arguments or the target are refused', async () => {
		const root = await tempDir();

		const unknown = await run(['--not-an-option'], root);

		expect(unknown.code).toBe(1);
		expect(unknown.errors.join('\n')).toContain('Unknown option --not-an-option');

		expect((await run(['taken', '--yes'], root)).code).toBe(0);
		const taken = await run(['taken', '--yes'], root);

		expect(taken.code).toBe(1);
		expect(taken.errors.join('\n')).toMatch(/already exists/);
	});
});

describe('create-strata CLI', () => {
	test('prints help without kit levels', async () => {
		const result = Bun.spawnSync({
			cmd: ['bun', 'packages/create-strata/cli.ts', '--help'],
			cwd: repoRoot,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.exitCode).toBe(0);
		const out = result.stdout.toString();

		expect(out).toContain('create-strata');
		expect(out).toContain('--frontend');
		expect(out).toContain('--api-tokens');
	});

	test('scaffolds with --yes', async () => {
		const root = await tempDir();

		const result = Bun.spawnSync({
			cmd: ['bun', join(repoRoot, 'packages/create-strata/cli.ts'), 'cli-hobby', '--yes'],
			cwd: root,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.exitCode).toBe(0);
		const out = result.stdout.toString();

		expect(out).toContain('bun run db:migrate');
		expect(out).toContain('bun run dev');
		expect(out).toContain('docker compose up -d --wait --wait-timeout 180');
		expect(existsSync(join(root, 'cli-hobby/src/app.ts'))).toBe(true);
	});

	test('a generated application awaits module registration before it is ready', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['probe-providers', '--frontend=api', '--yes']);

		const probeDir = join(app, 'src/modules/probe');

		await mkdir(probeDir, { recursive: true });
		await writeFile(
			join(probeDir, 'index.ts'),
			`import { createServiceToken } from "#core/contracts/token";
import { resourceService } from "#core/contracts/services";
import type { AppModule } from "#bootstrap/contracts";

export const PROBE_TOKEN = createServiceToken<string>("probe.module.token");
let closed=false;
export const isProbeClosed=()=>closed;

const probeModule: AppModule = {
  name: "probe",
  providers: [
    resourceService(PROBE_TOKEN, {
      create: () => ({
        name: "probe.service",
        async open() {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { ok: true as const, value: "module-service" };
        },
        close() { closed=true; },
      }),
    }),
  ],
};

export default probeModule;
`,
		);

		await installOnCheckout(app);

		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'api';
		process.env.AUTH_DEV_HEADERS = 'true';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';

		try {
			const { boot: bootGenerated } = await loadGeneratedApp(app);

			const { PROBE_TOKEN, isProbeClosed } = await import(`${join(probeDir, 'index.ts')}`);

			const { context } = await bootGenerated({ migrate: false });

			expect(context.container.resolve(PROBE_TOKEN)).toBe('module-service');
			await context.dispose();
			expect(isProbeClosed()).toBe(true);
		} finally {
			process.chdir(repoRoot);
		}
	});

	test('generated metrics read the migrated outbox instead of creating one', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'metrics-runtime-boot',
			'--frontend=api',
			'--metrics',
			'--yes',
		]);

		await installOnCheckout(app);
		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'api';
		process.env.AUTH_DEV_HEADERS = 'true';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';
		process.env.METRICS_TOKEN = 'generated-metrics-fixture';
		const { boot: bootGenerated } = await loadGeneratedApp(app, {
			metrics: { outbox: {}, failedJobs: {} },
		});

		let context: Awaited<ReturnType<typeof bootGenerated>>['context'] | undefined;

		let server: NonNullable<Awaited<ReturnType<typeof bootGenerated>>['server']> | undefined;

		try {
			const boot = await bootstrapOnFreePort(bootGenerated, {
				migrate: true,
				mode: 'http',
				server: { hostname: '127.0.0.1' },
			});

			const run = fixtureRun(boot);

			context = boot.context;
			server = requiredServer(boot.server);
			const scrape = () =>
				fetch(`http://127.0.0.1:${server?.port}/metrics`, {
					headers: { authorization: 'Bearer generated-metrics-fixture' },
				}).then((response) => response.text());

			const body = await scrape();

			expect(body).toContain('http_requests_total');
			expect(body).toContain('strata_outbox_collector_success 1');
			expect(body).toContain('strata_outbox_deliveries_sample{state="pending_due"} 0');
			expect(body).toContain('strata_queue_failed_job_collector_success 1');
			// Dev boot runs file migrations. The collector only reads strata_outbox_*.
			const tables = await run((database) =>
				database.execute<{ name: string }>({
					text: "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'",
					params: [],
				}),
			);

			expect(tables.some((row: { name: string }) => row.name === 'strata_outbox_delivery')).toBe(
				true,
			);
			await boot.context.dispose();
			server = undefined;
			await context.dispose();
			// Invalid runtime options must also follow the generated startup cleanup path.
			const invalid = await loadGeneratedApp(app, { metrics: { failedJobs: { sampleLimit: 0 } } });

			await expect(invalid.boot()).rejects.toThrow();
		} finally {
			server?.stop(true);
			await context?.dispose();
		}
	});

	test('API app boots and answers GET /health', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['boot-hobby', '--frontend=api', '--yes']);

		await installOnCheckout(app);

		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'api';
		process.env.AUTH_DEV_HEADERS = 'true';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';

		try {
			const { boot: bootGenerated } = await loadGeneratedApp(app);

			// Unmigrated database: the process is up but must not enter rotation.
			const unmigrated = await bootstrapOnFreePort(bootGenerated, {
				migrate: false,
				mode: 'http',
				server: { hostname: '127.0.0.1' },
			});

			const coldServer = requiredServer(unmigrated.server);

			try {
				const cold = await fetch(`http://127.0.0.1:${coldServer.port}/health`);

				expect(cold.status).toBe(503);
				expect(await cold.text()).toBe('degraded');
				// Readiness includes deployed migration history. Liveness only checks HTTP.
				const ready = await fetch(`http://127.0.0.1:${coldServer.port}/ready`);

				expect(ready.status).toBe(503);
				expect(ready.headers.get('content-type')).toContain('application/json');
				const readyBody = (await ready.json()) as { status: string; checks?: unknown };

				expect(readyBody).toMatchObject({ status: 'not_ready' });
				expect((await fetch(`http://127.0.0.1:${coldServer.port}/live`)).status).toBe(200);
				expect(readyBody.checks).toBeUndefined();
			} finally {
				await unmigrated.context.dispose();
			}

			const boot = await bootstrapOnFreePort(bootGenerated, {
				migrate: true,
				mode: 'http',
				server: { hostname: '127.0.0.1' },
			});

			await seedGeneratedApp(app);
			const server = requiredServer(boot.server);

			try {
				const response = await fetch(`http://127.0.0.1:${server.port}/health`);

				expect(response.status).toBe(200);
				expect(await response.text()).toBe('ok');
				// The seeded users stop an ordinary rollback before it drops anything.
				const { migrations } = await loadGeneratedApp(app);

				await expect(migrations.rollback({ ...process.env })).rejects.toThrow(
					'Cannot roll back the account schema while it holds users',
				);
				expect((await fetch(`http://127.0.0.1:${server.port}/health`)).status).toBe(200);
				const sql = new SQL(databaseUrl);

				try {
					await sql`DELETE FROM framework_migrations WHERE name = '0002_account_schema'`;
				} finally {
					await sql.close();
				}

				// A missing schema record invalidates readiness when the bounded probe cache expires.
				const rolledBack = await waitForHealthDegradation(`http://127.0.0.1:${server.port}/health`);

				expect(rolledBack.status).toBe(503);
				expect(await rolledBack.text()).toBe('degraded');
				expect((await fetch(`http://127.0.0.1:${server.port}/ready`)).status).toBe(503);
				expect((await fetch(`http://127.0.0.1:${server.port}/live`)).status).toBe(200);
			} finally {
				await boot.context.dispose();
			}
		} finally {
			process.chdir(repoRoot);
		}
	});

	test('React generators use scoped renderers and serve complete pages', async () => {
		const root = await tempDir();

		for (const auth of ['cookie', 'cookie-token'] as const) {
			const app = generateFromArgs(root, [
				`views-${auth}`,
				...publicAuthFlags(auth),
				'--oidc',
				'--yes',
			]);

			const composition = await readFile(join(app, 'src/app.ts'), 'utf8');

			expect(composition).toContain('frontend: "react",');
			const webRoutes = await readFile(join(app, 'src/routes/web.ts'), 'utf8');

			expect(webRoutes).toContain('view(Home, { signedIn: visitor !== null }');
		}

		const routes = await generatedRouteInventory(['--frontend=react', '--oidc']);

		expect(routes['/register POST']).toMatchObject({ options: { surface: 'web' } });
		expect(routes['/auth/oidc GET']).toMatchObject({
			options: { identity: true },
			openApi: { summary: 'Start OIDC sign-in' },
		});
		expect(routes['/auth/oidc/callback GET']).toMatchObject({
			options: { identity: true },
			openApi: { summary: 'Complete OIDC sign-in' },
		});
	});

	test('cookie HTML app serves welcome, login, register, and signs in', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'cookie-app',
			'--oidc',
			'--frontend=react',
			'--registration',
			'--yes',
		]);

		await installOnCheckout(app);

		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'react';
		process.env.SESSION_SECRET = 'dev-session-secret-change-me-please-32ch';
		process.env.AUTH_DEV_HEADERS = 'false';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';
		process.env.OIDC_ISSUER = 'https://idp.example.test';
		process.env.OIDC_CLIENT_ID = 'fixture-client';
		process.env.OIDC_CLIENT_SECRET = 'fixture-secret';

		function cookieHeader(response: Response, previous = ''): string {
			const jar = new Map<string, string>();

			for (const part of previous
				.split(';')
				.map((item) => item.trim())
				.filter(Boolean)) {
				const [name, ...rest] = part.split('=');

				if (name) {
					jar.set(name, rest.join('='));
				}
			}

			for (const header of response.headers.getSetCookie()) {
				const pair = header.split(';')[0] ?? '';

				const [name, ...rest] = pair.split('=');

				if (name) {
					jar.set(name, rest.join('='));
				}
			}

			return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
		}

		try {
			const { boot: bootGenerated } = await loadGeneratedApp(app);

			const boot = await bootstrapOnFreePort(bootGenerated, {
				migrate: true,
				mode: 'http',
				server: { hostname: '127.0.0.1' },
			});

			const run = fixtureRun(boot);

			expect(await executeFixture(run, 'SELECT COUNT(*)::int AS count FROM users')).toEqual([
				{ count: 0 },
			]);
			await seedGeneratedApp(app);
			const server = requiredServer(boot.server);

			const origin = `http://127.0.0.1:${server.port}`;

			try {
				const home = await fetch(`${origin}/`);

				const login = await fetch(`${origin}/login`);

				const register = await fetch(`${origin}/register`);

				const forgot = await fetch(`${origin}/forgot-password`);

				const health = await fetch(`${origin}/health`);

				const loginHtml = await login.text();

				expect(home.status).toBe(200);
				const homeHtml = await home.text();

				expect(homeHtml.replaceAll('<!-- -->', '')).toContain('Welcome to cookie-app');
				expect(homeHtml).toContain('<div id="page-content">');
				expect(homeHtml).toContain('<html');
				// A visitor is shown no account of the development seed.
				for (const seeded of ['demo@example.com', 'StrataDemo!ChangeMe', 'admin@example.test']) {
					expect(homeHtml).not.toContain(seeded);
				}

				expect(login.status).toBe(200);
				expect(loginHtml).toContain('Sign in');
				expect(loginHtml).toContain('<div id="page-content">');
				expect(loginHtml).toContain('name="_token"');
				expect(register.status).toBe(200);
				expect(await register.text()).toContain('Create account');
				expect(forgot.status).toBe(200);
				expect(await forgot.text()).toContain('Forgot password');
				expect(health.status).toBe(200);
				expect(await health.text()).toBe('ok');

				process.env.OIDC_ISSUER = 'https://idp.example.test';
				process.env.OIDC_CLIENT_ID = 'fixture-client';
				process.env.OIDC_CLIENT_SECRET = 'fixture-secret';
				delete process.env.OIDC_REDIRECT_URI;
				const configured = await bootstrapOnFreePort(bootGenerated, {
					mode: 'http',
					server: { hostname: '127.0.0.1' },
				});

				try {
					const page = await fetch(
						`http://127.0.0.1:${requiredServer(configured.server).port}/login`,
					);

					expect(await page.text()).toContain('href="/auth/oidc"');
				} finally {
					await configured.context.dispose();
				}

				process.env.APP_URL = origin;

				const token = /name="_token" value="([^"]+)"/.exec(loginHtml)?.[1];

				expect(token).toBeTruthy();
				const cookies = cookieHeader(login);

				const csrfRejected = await fetch(`${origin}/login`, {
					method: 'POST',
					headers: { cookie: cookies, origin },
					body: new URLSearchParams({ email: 'demo@example.com', password: 'incorrect' }),
				});

				expect(csrfRejected.status).toBe(403);
				const invalidLogin = await fetch(`${origin}/login`, {
					method: 'POST',
					headers: { cookie: cookies, origin },
					body: new URLSearchParams({
						_token: token ?? '',
						email: 'demo@example.com',
						password: 'incorrect',
					}),
				});

				expect(invalidLogin.status).toBe(422);
				const invalidHtml = await invalidLogin.text();

				expect(invalidHtml).toContain('These credentials do not match our records.');
				expect(invalidHtml).toContain('<div id="page-content">');
				expect(invalidHtml).toContain('name="_token"');

				const signedIn = await fetch(`${origin}/login`, {
					method: 'POST',
					headers: {
						cookie: cookies,
						origin,
						'content-type': 'application/x-www-form-urlencoded',
					},
					body: new URLSearchParams({
						_token: token ?? '',
						email: 'demo@example.com',
						password: 'StrataDemo!ChangeMe',
					}),
					redirect: 'manual',
				});

				expect(signedIn.status).toBe(302);
				expect(signedIn.headers.get('location')).toBe('/');
				const sessionCookies = cookieHeader(signedIn, cookies);

				const welcome = await fetch(`${origin}/`, { headers: { cookie: sessionCookies } });

				expect(welcome.status).toBe(200);
				expect(await welcome.text()).toContain('demo@example.com');
				const { accountServices } = await loadGeneratedApp(app);

				const resolvedUser = await boot.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'generated-cookie-reader-test' } },
					(ports: ExecutionPersistence) =>
						boot.context.container
							.resolve(accountServices)
							.session(ports)
							.resolve(new Request(`${origin}/`, { headers: { cookie: sessionCookies } })),
				);

				expect(resolvedUser).toMatchObject({
					name: 'Demo User',
					email: 'demo@example.com',
					isActive: true,
					authVersion: 0,
					role: 'member',
				});

				// An account without a password confirms through its identity provider.
				await executeFixture(run, "UPDATE users SET password = '' WHERE email = $1", [
					'demo@example.com',
				]);
				const confirm = await fetch(`${origin}/confirm-password`, {
					headers: { cookie: sessionCookies },
				});

				expect(confirm.status).toBe(200);
				const confirmHtml = await confirm.text();

				expect(confirmHtml).toContain('This account has no password.');
				expect(confirmHtml).toContain('href="/auth/oidc"');
				expect(confirmHtml).not.toContain('type="password"');
			} finally {
				await boot.context.dispose();
			}
		} finally {
			process.chdir(repoRoot);
		}
	});
});

test('refused flags leave an existing directory as it was', async () => {
	const root = await tempDir();

	const target = join(root, 'protected-app');

	await mkdir(target);
	await writeFile(join(target, 'keep.txt'), 'preserved');
	expect(() =>
		generateProject({
			projectName: 'protected-app',
			targetDir: target,
			flags: { frontend: 'api', saml: true },
			templateRoot: resolveTemplateRoot(),
		}),
	).toThrow('leave out --frontend api or --saml');
	expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('preserved');
});

test('a generated application discovers its policies without a module policy list', async () => {
	const root = await tempDir();

	const app = generateFromArgs(root, ['policy-registry', '--frontend=api', '--yes']);

	await mkdir(join(app, 'src/policies'), { recursive: true });
	await writeFile(
		join(app, 'src/policies/InventoryPolicy.ts'),
		`import {Policy} from "#core/auth/policy";
export default class InventoryPolicy extends Policy {
  static resource = "inventory";
  override viewAny(){return true;}
}
`,
	);
	const moduleDirectory = join(app, 'src/modules/policy-fixture');

	await mkdir(moduleDirectory, { recursive: true });
	await writeFile(
		join(moduleDirectory, 'index.ts'),
		`import type {AppModule} from "#bootstrap/contracts";
import {defineRoutes,get} from "#bootstrap/routes";
const module:AppModule={name:"policy-fixture",routes:defineRoutes({
  allowed:get("/policy-fixture",()=>new Response("allowed"),{policy:{resource:"inventory",action:"viewAny"}}),
  denied:get("/policy-denied",()=>new Response("unreachable"),{policy:{resource:"inventory",action:"create"}}),
})};
export default module;
`,
	);
	await installOnCheckout(app);
	const databaseUrl = await isolatedDatabaseUrl();

	process.chdir(app);
	Object.assign(process.env, {
		...isolatedRuntimeEnvironment(databaseUrl),
		APP_ENV: 'local',
		FRONTEND_MODE: 'api',
		MAIL_DRIVER: 'log',
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
	});
	const { boot: bootGenerated } = await loadGeneratedApp(app);

	const boot = await bootstrapOnFreePort(bootGenerated, {
		migrate: false,
		mode: 'http',
		server: { hostname: '127.0.0.1' },
	});

	try {
		const server = requiredServer(boot.server);

		for (const [path, status] of [
			['/api/v1/policy-fixture', 200],
			['/api/v1/policy-denied', 403],
		] as const) {
			const response = await fetch(`http://127.0.0.1:${server.port}${path}`);

			expect(response.status).toBe(status);
			await response.text();
		}
	} finally {
		await boot.context.dispose();
	}
});
