import { resolveTokenPepper } from '@getstrata/core/auth/tokenHash';
import { requireConfiguredSecret } from '@getstrata/core/runtime/appKeyPrefix';
import { generateTotp } from '@getstrata/core/security/totp';

import { quoteSqlIdentifier } from '../../../src/core/tenant/enableTenantRls';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

function requiredServer<T>(server: T | undefined): T {
	if (!server) {
		throw new Error('Expected application-owned HTTP server');
	}

	return server;
}

async function prepareObserverFixture(app: string): Promise<void> {
	const path = join(app, 'src/models/User.ts');

	let source = await readFile(path, 'utf8');

	source =
		'import {createServiceToken} from "@getstrata/core/contracts/token";\nimport {valueService} from "@getstrata/core/contracts/services";\nimport type {ModelObserver} from "@getstrata/core/database/definitions";\n' +
		source;
	source = source
		.replace(
			'class User extends defineModel({',
			'const FixtureObserver=createServiceToken<ModelObserver<User>>("fixture.user.observer");\nexport function fixtureObserverService(observer:ModelObserver<User>){return valueService(FixtureObserver,observer); }\nclass User extends defineModel({',
		)
		.replace(
			'  static $fillable =',
			'  static $observers = [FixtureObserver];\n  static $fillable =',
		);

	if (
		!source.includes('const FixtureObserver=') ||
		!source.includes('static $observers = [FixtureObserver]')
	) {
		throw new Error('Generated observer fixture did not match the User model class.');
	}

	await writeFile(path, source);
}

import type {
	ExecutionPersistence,
	PersistenceInvocation,
} from '@getstrata/core/contracts/persistence';
import type { Model } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';

type FixtureRow = {
	id: number;
	name: string;
	email: string;
	password: string;
	tenant_id: number;
	email_verified_at: string | null;
	consumed_at: string | null;
	auth_version: number;
	is_active: boolean;
	[key: string]: unknown;
};

type FixtureRun = <T>(work: (database: DatabaseSession) => Promise<T>) => Promise<T>;

function fixtureRun(boot: { invoke: PersistenceInvocation }): FixtureRun {
	return (work) =>
		boot.invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'generated-test-fixture' } },
			({ database }) => work(database),
		);
}

/** Injected write failure: a check violation (23514) is a classified constraint failure, a 400. */
const REJECT_WRITE_FUNCTION =
	"CREATE OR REPLACE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected write failure' USING ERRCODE = 'check_violation'; END $$";

function executeFixture(run: FixtureRun, text: string, params: readonly unknown[] = []) {
	return run((database) => database.execute({ text, params }));
}

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQL } from 'bun';

import {
	generateProject,
	resolveTemplateRoot,
	runCreateStrata,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
	usage,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { defaultLayers, exampleAppLayers } from '../../../packages/strata-starter/src/presets.ts';
import {
	type Prompter,
	promptLayers,
	resolveStarterPlan,
} from '../../../packages/strata-starter/src/prompt.ts';
import { collectSpawnOutput } from '../../../scripts/bun-test-output.ts';
import { candidatePackage } from '../../../scripts/candidate-packages.ts';
import { postgresUrlOptions } from '../../../src/core/database/postgresNative';
import { bootstrapOnFreePort } from '../../helpers/freePort.ts';
import { waitForHealthDegradation } from '../../helpers/healthProbeExpiry';
import {
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	type IsolatedPostgres,
} from '../../helpers/isolatedPostgres';
import { isolatedRuntimeEnvironment } from '../../helpers/isolatedRuntimeEnvironment';
import { csrfCookieValue, jsonCsrfHeaders, mergeCookies } from '../../helpers/jsonCsrf';
import { LEGACY_APP_NAME } from '../../helpers/legacyNames';
import { createOperationsRole } from '../../helpers/operationsRole';
import {
	fixtureLayers,
	parseFixtureArgs,
	publishedStarterArgs,
} from '../../helpers/starterFixture.ts';
import { appTest, installGeneratedAppDependencies, repoRoot } from '../../unit/cli/helpers';

const tempDirectories: string[] = [];

const databases: IsolatedPostgres[] = [];

const operationsRoles: Awaited<ReturnType<typeof createOperationsRole>>[] = [];

/** A throwaway PostgreSQL database for one generated app, dropped after the test. */
async function isolatedDatabaseUrl(): Promise<string> {
	const database = await createIsolatedPostgres('starter_generate');

	databases.push(database);

	return database.url;
}

/** Keep RLS HTTP traffic restricted and fixture maintenance on its own role. */
async function isolatedRlsEnvironment(databaseUrl: string): Promise<Record<string, string>> {
	const environment = isolatedRuntimeEnvironment(databaseUrl);

	const operations = await createOperationsRole(databaseUrl);

	operationsRoles.push(operations);
	const operationsUrl = new URL(environment.DATABASE_URL);

	operationsUrl.username = new URL(operations.url).username;
	operationsUrl.password = new URL(operations.url).password;

	return {
		...environment,
		OPERATIONS_DATABASE_URL: operationsUrl.href,
	};
}

const ENV_KEYS = [
	'APP_KEY_PREFIX',
	'APP_DATABASE_URL',
	'MIGRATION_DATABASE_URL',
	'OPERATIONS_DATABASE_URL',
	'KMS_ENCRYPTION_KEYRING',
	'LOGIN_RATE_LIMIT_PER_WINDOW',
	'FEATURE_MFA',
	'FEATURE_EMAIL_VERIFICATION',
	'FEATURE_REGISTRATION',
	'FEATURE_SCIM',
	'SCIM_BEARER_TOKEN',
	'SCIM_TENANT_TOKENS',
	'REDIS_URL',
	'DATABASE_URL',
	'APP_URL',
	'APP_ENV',
	'FRONTEND_MODE',
	'AUTH_DEV_HEADERS',
	'TENANT_DEV_HEADERS',
	'AUTH_BASIC_ENABLED',
	'TENANCY_DRIVER',
	'SESSION_SECRET',
	'SIGNED_URL_SECRET',
	'CSRF_SECRET',
	'TOKEN_HASH_PEPPER',
	'API_TOKEN_DEFAULT_EXPIRY_DAYS',
	'CACHE_DRIVER',
	'QUEUE_DRIVER',
	'MAIL_DRIVER',
	'METRICS_TOKEN',
	'FEATURE_OAUTH',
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

	for (const operations of operationsRoles.splice(0)) {
		await operations.drop();
	}
});

async function tempDir(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), 'strata-starter-'));

	tempDirectories.push(directory);

	return directory;
}

async function installPackedGeneratedApp(app: string): Promise<void> {
	const archiveDirectory = await tempDir();

	const packagePath = join(app, 'package.json');

	const pkg = JSON.parse(await readFile(packagePath, 'utf8'));

	for (const part of ['core', 'bootstrap', 'cli'] as const) {
		pkg.dependencies[`@getstrata/${part}`] =
			`file:${await candidatePackage(part, archiveDirectory)}`;
	}

	await writeFile(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
	installGeneratedAppDependencies(app);
	const installed = Object.fromEntries(
		['core', 'bootstrap', 'cli'].map((part) => {
			const path = createRequire(packagePath).resolve(`@getstrata/${part}`);

			expect(path.startsWith(join(app, 'node_modules/'))).toBe(true);

			return [part, path];
		}),
	);

	const evidence = process.env.STRATA_GENERATED_APP_EVIDENCE_DIR;

	if (evidence) {
		const directory = await mkdtemp(join(evidence, 'installed-'));

		await writeFile(join(directory, 'package.json'), await readFile(packagePath));
		await writeFile(join(directory, 'bun.lock'), await readFile(join(app, 'bun.lock')));
		await writeFile(join(directory, 'resolved.json'), JSON.stringify({ app, installed }, null, 2));
	}
}

/** Security workflows and explicit route wrappers are emitted into their app-owned files. */
async function generatedAuthSource(app: string): Promise<string> {
	const files = [
		'src/http/controllers/AuthController.ts',
		'src/routes/api.ts',
		'src/routes/web.ts',
	];

	if (existsSync(join(app, 'src/http/controllers/AuthWebController.ts'))) {
		files.push('src/http/controllers/AuthWebController.ts');
	}

	return (await Promise.all(files.map((file) => readFile(join(app, file), 'utf8')))).join('\n');
}

async function generatedScimSource(app: string): Promise<string> {
	return (
		await Promise.all([
			readFile(join(app, 'src/http/controllers/ScimController.ts'), 'utf8'),
			readFile(join(app, 'src/routes/api.ts'), 'utf8'),
		])
	).join('\n');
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

for (const tenancy of ['none', 'rls'] as const) {
	appTest(
		`published test migrations and HTTP tests isolate development data with ${tenancy} tenancy`,
		async () => {
			const root = await tempDir();

			const app = generateFromArgs(root, [
				`isolation-${tenancy}`,
				'--frontend=api',
				`--tenancy=${tenancy}`,
				'--yes',
			]);

			await installPackedGeneratedApp(app);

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

			const trace = join(app, 'provisions.log');

			const helper = join(app, 'src/bootstrap/ensureDatabase.ts');

			await Bun.write(
				helper,
				'import { appendFile } from "node:fs/promises";\n' +
					(await Bun.file(helper).text()).replace(
						'  const environment = databaseEnvironment(',
						`  await appendFile(${JSON.stringify(trace)}, String(options.provision) + "\\n");\n  const environment = databaseEnvironment(`,
					),
			);

			const environment = {
				APP_ENV: 'development',
				NODE_ENV: 'development',
				PATH: process.env.PATH,
				DATABASE_URL: developmentUrl,
				APP_DATABASE_URL: devRuntime.href,
				MIGRATION_DATABASE_URL: developmentUrl,
				TEST_DATABASE_URL: runtime.href,
				TEST_OPERATIONS_DATABASE_URL: tenancy === 'rls' ? operations.href : undefined,
				TEST_MIGRATION_DATABASE_URL: testUrl,
				STRATA_APP_PASSWORD: tenancy === 'rls' ? runtime.password : crypto.randomUUID(),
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
				if (tenancy === 'none') {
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
				expect(await Bun.file(trace).exists()).toBe(false);
				await verifyDevelopment();

				const denied = await run(args, {
					TEST_DATABASE_URL: devRuntime.href.replace('localhost:', '127.0.0.1:'),
					TEST_MIGRATION_DATABASE_URL: developmentUrl.replace('localhost:', '127.0.0.1:'),
					TEST_OPERATIONS_DATABASE_URL: undefined,
				});

				expect(denied.exitCode).toBe(1);
				expect(denied.output).toContain('separate from DATABASE_URL');
				expect(await Bun.file(trace).exists()).toBe(false);
				await verifyDevelopment();

				const migrated = await run(args);

				expect(migrated.exitCode, migrated.output).toBe(0);
				expect(await Bun.file(trace).text()).toBe('true\n');
				expect(await testing.unsafe('SELECT id FROM users')).toEqual([]);
				await verifyDevelopment();

				const seeded = await run([...args, '--seed']);

				expect(seeded.exitCode, seeded.output).toBe(0);
				expect(await Bun.file(trace).text()).toBe('true\ntrue\nfalse\n');
				expect(await testing.unsafe('SELECT name, is_admin FROM users ORDER BY name')).toEqual([
					{ name: 'Demo User', is_admin: false },
				]);
				await verifyDevelopment();

				const tested = await run(['test']);

				expect(tested.exitCode, tested.output).toBe(0);
				expect(tested.output).toContain('(pass) application HTTP composition');
				expect(await Bun.file(trace).text()).toBe('true\ntrue\nfalse\nfalse\n');
				await verifyDevelopment();
			} finally {
				const control = new SQL(postgresUrlOptions(process.env.MIGRATION_DATABASE_URL ?? ''));

				try {
					await Promise.all([development.close(), testing.close()]);

					await Promise.all([developmentDatabase.drop(), testDatabase.drop()]);

					await control.unsafe(
						`DROP ROLE IF EXISTS "${runtime.username}", "${operations.username}"`,
					);
				} finally {
					await control.close();
				}
			}
		},
	);
}

function scriptedPrompter(script: {
	select?: string[];
	confirm?: boolean[];
	registration?: boolean;
	passkeys?: boolean;
	question?: string[];
	multiSelect?: string[][];
	onMultiSelect?: (message: string, values: string[]) => void;
	onConfirm?: (message: string, defaultValue: boolean | undefined) => void;
}): Prompter {
	const select = [...(script.select ?? [])];

	const confirm = [...(script.confirm ?? [])];

	const question = [...(script.question ?? [])];

	const multiSelect = [...(script.multiSelect ?? [])];

	return {
		async question(_message, defaultValue) {
			if (question.length === 0) {
				return defaultValue ?? '';
			}

			return question.shift() ?? defaultValue ?? '';
		},
		async confirm(message, defaultValue) {
			script.onConfirm?.(message, defaultValue);

			if (message === 'Allow public registration?') {
				return script.registration ?? false;
			}

			if (message === 'Offer passkeys (WebAuthn) alongside passwords?') {
				return script.passkeys ?? false;
			}

			if (confirm.length === 0) {
				throw new Error(`unexpected confirm: ${message}`);
			}

			return confirm.shift() ?? false;
		},
		async select(message, choices, defaultValue) {
			if (select.length === 0) {
				throw new Error(`unexpected select: ${message}`);
			}

			const value = select.shift();

			if (!value || !choices.some((choice) => choice.value === value)) {
				throw new Error(`scripted select "${value}" is not in choices for: ${message}`);
			}

			return value as typeof defaultValue;
		},
		async multiSelect<T extends string>(
			_message: string,
			choices: Array<{ value: T; label: string; enabled: boolean }>,
		): Promise<T[]> {
			script.onMultiSelect?.(
				_message,
				choices.map((choice) => choice.value),
			);

			if (multiSelect.length === 0) {
				throw new Error(`unexpected multiSelect: ${_message}`);
			}

			const values = multiSelect.shift() ?? [];

			for (const value of values) {
				if (!choices.some((choice) => choice.value === value)) {
					throw new Error(`scripted multiSelect "${value}" is not in choices for: ${_message}`);
				}
			}

			return values as T[];
		},
		close() {},
	};
}

describe('create-strata args', () => {
	test('defaults to server-rendered React with cookie auth without docker', () => {
		const flags = parseCreateStrataArgs(['acme', '--yes']);

		expect(flags.projectName).toBe('acme');
		const layers = layersFromFlags(flags);

		expect(layers.frontend).toBe('react');
		expect('database' in layers).toBe(false);
		expect(layers.auth).toBe('cookie');
		expect(layers.docker.enabled).toBe(false);
	});

	test.each(['--frontend=api', '--frontend=react'])('account defaults for %s', (frontend) => {
		const layers = layersFromFlags(parseCreateStrataArgs(['demo', frontend, '--yes']));

		expect(layers.registration).toBeFalsy();
		expect(layers.extras.mfa).toBe(true);
		expect(layers.extras.emailVerification).toBe(true);
		const flags = parseCreateStrataArgs(['demo', frontend, '--registration']);

		expect(layersFromFlags(flags)).toMatchObject({
			registration: true,
			extras: { mfa: true, emailVerification: true },
		});
	});

	test.each(['--no-mfa', '--no-email-verification'])(
		'refuses the retired %s option as unknown',
		(flag) => {
			expect(() => parseCreateStrataArgs(['demo', flag])).toThrow(`Unknown option ${flag}.`);
		},
	);
	test('interactive public signup is a separate choice', async () => {
		const layers = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
				registration: true,
			}),
		);

		expect(layers.registration).toBe(true);
	});

	test('the wizard does not ask for a layer given as a flag', async () => {
		const asked: string[] = [];

		const prompter = scriptedPrompter({
			// Tenancy and Cache come from flags; a Tenancy prompt would receive 'sync' and fail.
			select: ['react', 'sync', 'log', 'local'],
			multiSelect: [[]],
			confirm: [false],
		});

		const select = prompter.select.bind(prompter);

		prompter.select = (message, choices, defaultValue) => {
			asked.push(message);

			return select(message, choices, defaultValue);
		};
		const layers = await promptLayers(
			parseCreateStrataArgs(['demo', '--tenancy', 'rls', '--cache=redis']),
			prompter,
		);

		expect(asked).toEqual([
			'Frontend',
			'Queue',
			'Mail',
			expect.stringContaining('supporting tools'),
		]);
		expect(layers.tenancy).toBe('rls');
		expect(layers.cache).toBe('redis');
	});

	test('the wizard offers passkeys, off by default, unless --passkeys decided it', async () => {
		const defaults = new Map<string, boolean | undefined>();

		const layers = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
				passkeys: true,
				onConfirm: (message, defaultValue) => defaults.set(message, defaultValue),
			}),
		);

		expect(layers.passkeys).toBe(true);
		expect(defaults.get('Offer passkeys (WebAuthn) alongside passwords?')).toBe(false);
		const declined = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
			}),
		);

		expect(declined.passkeys).toBeUndefined();
		const asked: string[] = [];

		await promptLayers(
			parseCreateStrataArgs(['demo', '--passkeys']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
				onConfirm: (message) => asked.push(message),
			}),
		);
		expect(asked.some((message) => message.includes('passkeys'))).toBe(false);
	});

	test.each(['--extras', '--corporate'])('refuses the retired no-op %s option', (flag) => {
		expect(() => parseCreateStrataArgs(['demo', flag])).toThrow(`Unknown option ${flag}.`);
	});

	test('API apps use tokens and React apps can add external clients', () => {
		expect(layersFromFlags(parseCreateStrataArgs(['api', '--frontend=api', '--yes'])).auth).toBe(
			'token',
		);
		const flags = parseCreateStrataArgs(['demo', '--api-tokens', '--no-interactive']);

		expect(layersFromFlags(flags).auth).toBe('cookie-token');
	});

	test('unattended API creation derives tokens without prompting', async () => {
		const flags = parseCreateStrataArgs(['--frontend', 'api', '--no-interactive']);

		const plan = await resolveStarterPlan(flags, scriptedPrompter({}));

		expect(plan.projectName).toBe('strata-app');
		expect(plan.layers.auth).toBe('token');
		expect(plan.layers.frontend).toBe('api');
	});

	test('rejects both spellings of the retired --auth selector as unknown options', () => {
		for (const args of [['--auth=headers'], ['--auth', 'cookie'], ['--auth=jwt']]) {
			expect(() => parseCreateStrataArgs(args)).toThrow(`Unknown option ${args[0]}.`);
		}
	});

	test('published smoke tests use real starter choices and refuse unsupported profiles', () => {
		const flags = ['--frontend=api', '--auth=cookie'];

		expect(() => publishedStarterArgs(flags)).toThrow('api/cookie');
		expect(publishedStarterArgs(['--frontend=react', '--auth', 'cookie-token'])).toEqual([
			'--frontend=react',
			'--api-tokens',
		]);
		expect(publishedStarterArgs(['--frontend=api', '--auth=token'])).toEqual(['--frontend=api']);
		// The fixture selection replaces a public `--api-tokens` given before it.
		expect(publishedStarterArgs(['--frontend=react', '--api-tokens', '--auth=cookie'])).toEqual([
			'--frontend=react',
		]);
	});

	test.each(['headers', 'jwt', 'cookie-token-jwt'])(
		'fixtures refuse the removed %s auth stack',
		(auth) => {
			expect(() => parseFixtureArgs([`--auth=${auth}`])).toThrow(`Invalid fixture auth: ${auth}.`);
		},
	);

	test.each(['server-htmx', 'spa-react', 'hybrid'])('rejects removed frontend %s', (frontend) => {
		expect(() => parseCreateStrataArgs(['demo', `--frontend=${frontend}`])).toThrow(
			'Expected react, api',
		);
	});

	test('parses layer overrides and docker flags', () => {
		const flags = parseCreateStrataArgs([
			'acme',
			'--frontend=react',
			'--api-tokens',
			'--cache=redis',
			'--queue=redis',
			'--docker',
			'--yes',
		]);

		const layers = layersFromFlags(flags);

		expect(layers.frontend).toBe('react');
		expect(layers.auth).toBe('cookie-token');
		expect(layers.cache).toBe('redis');
		expect(layers.docker.enabled).toBe(true);
		// Every app needs PostgreSQL, so --docker always includes it.
		expect(layers.docker.services.postgres).toBe(true);
		expect(layers.docker.services.redis).toBe(true);
		expect(layers.docker.services.adminer).toBe(false);
	});

	test('parses Docker selections and refuses conflicting flags', () => {
		const docker = parseCreateStrataArgs([
			'acme',
			'--cache=redis',
			'--queue=redis',
			'--docker',
			'--yes',
		]);

		expect(docker.docker).toBe(true);
		expect(layersFromFlags(docker).docker.services.postgres).toBe(true);
		expect(layersFromFlags(docker).docker.services.redis).toBe(true);
		expect(layersFromFlags(docker).docker.services.adminer).toBe(false);

		expect(() => parseCreateStrataArgs(['acme', '--docker', '--no-docker', '--yes'])).toThrow(
			'Conflicting options',
		);
		expect(layersFromFlags(parseCreateStrataArgs(['acme', '--no-docker'])).docker.enabled).toBe(
			false,
		);

		const subset = parseCreateStrataArgs([
			'acme',
			'--cache=redis',
			'--queue=redis',
			'--docker-services=postgres,redis',
			'--yes',
		]);

		expect(subset.dockerServices).toEqual(['postgres', 'redis']);

		expect(() => parseCreateStrataArgs(['acme', '--docker-services=mongo'])).toThrow(
			/Unknown docker service/,
		);
	});

	test('unknown --kit is rejected', () => {
		expect(() => parseCreateStrataArgs(['demo', '--kit=hobby'])).toThrow(/Unknown option/);
	});
});

describe('create-strata generate', () => {
	test('all auth choices omit bundled Notes and retain only selected auth models', async () => {
		const root = await tempDir();

		for (const auth of ['cookie', 'token', 'cookie-token']) {
			const app = generateFromArgs(root, [`minimal-${auth}`, `--auth=${auth}`, '--yes']);

			for (const path of [
				'src/models/Note.ts',
				'src/db/factories/NoteFactory.ts',
				'src/http/controllers/NoteController.ts',
				'src/listeners/noteCreatedWebhookListener.ts',
			]) {
				expect(existsSync(join(app, path))).toBe(false);
			}

			const register = await readFile(join(app, 'src/models/register.ts'), 'utf8');

			const schema = await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8');

			expect(register).not.toContain('Note');
			expect(schema).not.toContain('notes');
			expect(existsSync(join(app, 'src/models/User.ts'))).toBe(true);
			expect(schema.includes('CREATE TABLE IF NOT EXISTS sessions')).toBe(auth.includes('cookie'));
			expect(existsSync(join(app, 'src/models/ApiToken.ts'))).toBe(auth.includes('token'));
			expect(existsSync(join(app, 'resources/js/Pages/Home.tsx'))).toBe(true);
			expect(existsSync(join(app, 'resources/js/Pages/Auth/Login.tsx'))).toBe(
				auth.includes('cookie'),
			);
			const environment = await readFile(join(app, '.env.example'), 'utf8');

			expect(environment).toContain('\nSESSION_SECRET=');
			expect(environment).not.toContain('\nCSRF_SECRET=');
		}
	});

	test('default React app serves HTML and JSON cookie accounts', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['default-react', '--yes']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('FRONTEND_MODE=react');
		expect(env).toContain('SESSION_SECRET=');
		const auth = await generatedAuthSource(app);

		for (const path of ['/login', '/register', '/api/v1/auth/register', '/api/v1/auth/login']) {
			expect(auth).toContain(`"${path}":`);
		}

		for (const path of [
			'resources/js/Pages/Home.tsx',
			'resources/js/Pages/Auth/Login.tsx',
			'resources/js/Layouts/App.tsx',
			'resources/js/render.tsx',
			'src/models/User.ts',
		]) {
			expect(existsSync(join(app, path))).toBe(true);
		}

		expect(existsSync(join(app, 'frontend'))).toBe(false);
		expect(existsSync(join(app, 'views'))).toBe(false);
		expect(existsSync(join(app, 'docker-compose.yml'))).toBe(false);
		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.dependencies.react).toBeDefined();
		expect(manifest.dependencies['react-dom']).toBeDefined();
		expect(manifest.scripts['frontend:build']).toBeUndefined();
	});

	test('the API starter runs without docker compose', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['hobby-app', '--frontend=api', '--yes']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('FRONTEND_MODE=api');
		expect(env).toMatch(
			/^DATABASE_URL=postgresql:\/\/strata_app:dev-strata-app-change-me@localhost:5432\/hobby_app$/m,
		);
		expect(env).toContain('AUTH_DEV_HEADERS=false');
		expect(existsSync(join(app, 'docker-compose.yml'))).toBe(false);

		const layers = JSON.parse(await readFile(join(app, 'strata.layers.json'), 'utf8')) as {
			generatedBy: string;
		};

		expect(layers.generatedBy).toBe('create-strata');

		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('Docker Compose | off (local installs)');
		expect(readme).not.toContain('docker compose up -d');
		expect(readme).not.toContain('Laravel');
		expect(readme).not.toContain('WorkHub');
		expect(readme).not.toContain('—');
		expect(readme).toContain('docs/INTEGRATIONS.md');
		expect(readme).toContain('openapi:generate');
		expect(readme).toContain('openapi:check');

		const modelsRegister = await readFile(join(app, 'src/models/register.ts'), 'utf8');

		expect(modelsRegister).toContain(
			'export const modelDefinitions = Object.freeze([User, AuthOneTimeToken, ApiToken])',
		);
		expect(modelsRegister).not.toContain('repositoryDefinitions');
		expect(modelsRegister).not.toContain('\nimport { registerModelClass }');
		expect(modelsRegister).not.toContain('void registerModelClass;');
		expect(existsSync(join(app, 'src/models/Note.ts'))).toBe(false);
		const bootstrap = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(bootstrap).toContain('from "@getstrata/bootstrap/application"');
		expect(bootstrap).toContain('defineApp({');
		expect(bootstrap).toContain('models: modelDefinitions');
		expect(bootstrap).not.toContain('repositories: repositoryDefinitions');
		expect(existsSync(join(app, 'src/bootstrap/preload.ts'))).toBe(false);
		expect(existsSync(join(app, 'src/bootstrap/providers/index.ts'))).toBe(false);
		const { default: appConfig } = await import(join(app, 'src/config/app.ts'));

		expect(appConfig.frontend).toBe('api');
		expect(appConfig.tenancy).toBe('none');
		expect(appConfig.metrics).toBe(false);
		const authProvider = await readFile(join(app, 'src/bootstrap/auth.ts'), 'utf8');

		expect(authProvider).toContain('accountProvider(accounts,');
		expect(authProvider).not.toContain('AUTH_DEV_HEADERS === "false"');
		expect(readme).not.toContain('GET /metrics');

		const database = await readFile(join(app, 'src/bootstrap/database.ts'), 'utf8');

		expect(database).toContain('resolveDatabaseOptions(databaseEnvironment(environment))');
		expect(database).not.toContain('driver');
		expect(database).not.toContain('from "@getstrata/core"');

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
			scripts: Record<string, string>;
		};

		expect(pkg.dependencies['@getstrata/core']).toBe('^17.0.0');
		expect(pkg.scripts.dev).toBe('strata dev');
		expect(pkg.scripts['queue:work']).toBeUndefined();
		expect(existsSync(join(app, 'src/cli/register.ts'))).toBe(true);

		expect(readme).toMatch(/Strata app generated by `create-strata` \d+\.\d+\.\d+\./);
		expect(readme).not.toContain('dogfood');
		expect(readme).not.toContain('end-to-end');
		expect(readme).not.toMatch(LEGACY_APP_NAME);

		expect(existsSync(join(app, 'src/models/Note.ts'))).toBe(false);
		expect(existsSync(join(app, 'src/models/register.ts'))).toBe(true);
		expect(existsSync(join(app, 'src/models/User.ts'))).toBe(true);
		expect(existsSync(join(app, 'src/models/ApiToken.ts'))).toBe(true);
		// The published CLI runs the migrations defineApp finds; the app carries no runner.
		for (const runner of ['migrate', 'fresh', 'status', 'rollback', 'migrationRuntime']) {
			expect(existsSync(join(app, `src/db/${runner}.ts`))).toBe(false);
		}

		expect(await readFile(join(app, 'src/db/seed.ts'), 'utf8')).not.toContain('INSERT INTO notes');
		const schema = await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8');

		expect(schema).not.toContain('CREATE TABLE IF NOT EXISTS notes');
		expect(schema).toContain('CREATE TABLE IF NOT EXISTS failed_job');

		expect(existsSync(join(app, 'src/modules/site/index.ts'))).toBe(false);
		const healthBootstrap = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(healthBootstrap).toContain('migrations: { directory: "src/db/migrations"');
		expect(readme).toContain('until all migrations in the deployed code are recorded');
		expect(healthBootstrap).toContain('applicationRoutes({ api: apiRoutes, web: webRoutes })');
		expect(healthBootstrap).not.toContain('runWithMigrationBypass');

		const api = await readFile(join(app, 'docs/API.md'), 'utf8');

		expect(api).toContain('src/routes/api.ts');
		expect(api).not.toContain('NoteController');
		expect(api).toContain('the complete migration inventory');
		expect(api).not.toContain('SELECT id, body FROM notes');
		expect(api).not.toContain('/webhooks');
		expect(api).not.toContain('/billing');
	});

	test('postgres HTML with docker writes postgres, redis, and mailpit', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'ent-app',
			'--frontend=react',
			'--auth=cookie-token',
			'--cache=redis',
			'--queue=redis',
			'--mail=smtp',
			'--docker',
			'--yes',
		]);

		const compose = await readFile(join(app, 'docker-compose.yml'), 'utf8');

		expect(compose).toContain('postgres:');
		expect(compose).toContain('redis:');
		expect(compose).toContain('mailpit:');
		expect(compose).not.toContain('adminer:');
		expect(compose).toContain(`"127.0.0.1:\${POSTGRES_PORT:-5432}:5432"`);
		expect(compose).toContain(
			'./db/ensure-postgres-app-role.sql:/docker-entrypoint-initdb.d/01-strata-app-role.sql:ro',
		);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).not.toContain('http://localhost:8080');
		expect(readme).toContain('strata_app');

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain(
			'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/ent_app',
		);
		expect(env).toContain('NOSUPERUSER NOBYPASSRLS');
		expect(env).toContain('MAIL_TIMEOUT_MS=10000');
		expect(env).toContain('MAIL_SECURE=false');
		const { resolveSmtpConfig } = await import('@getstrata/core/mail/mailer');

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
		const init = await readFile(join(app, 'db/ensure-postgres-app-role.sql'), 'utf8');

		expect(init).toContain('CREATE ROLE "strata_app" LOGIN');
		expect(init).toContain('NOBYPASSRLS');
		expect(init).toContain('NOSUPERUSER');
		expect(init).toContain('GRANT CONNECT ON DATABASE "ent_app" TO "strata_app"');
		expect(init).toContain('REVOKE TEMPORARY ON DATABASE "ent_app" FROM PUBLIC;');
		expect(init).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public');
		expect(init).toContain('already-existing volume');
		expect(existsSync(join(app, 'db/ensure-postgres-app-role.sql'))).toBe(true);
		const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

		expect(config).toContain(
			'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/ent_app',
		);

		expect(existsSync(join(app, 'resources/js/Pages/Auth/Login.tsx'))).toBe(true);
		expect(existsSync(join(app, 'resources/js/Pages/Auth/Register.tsx'))).toBe(true);
		expect(existsSync(join(app, 'resources/js/Pages/Auth/ForgotPassword.tsx'))).toBe(true);
		const css = await readFile(join(app, 'public/assets/site.css'), 'utf8');

		expect(css).toContain('--accent');
		expect(existsSync(join(app, 'src/modules/careers'))).toBe(false);
		expect(existsSync(join(app, 'resources/views/organizations'))).toBe(false);

		const auth = await readFile(join(app, 'src/bootstrap/auth.ts'), 'utf8');

		expect(auth).not.toContain('createCookieSessionAuthManager');
		expect(auth).not.toContain('createPersistentAuthManager');
		expect(auth).toContain('accountProvider(accounts, { ...authConfig');
		expect(await readFile(join(app, 'src/config/auth.ts'), 'utf8')).toContain(
			'guards: ["api","session"]',
		);
	});

	test('postgres --no-docker skips compose and documents local installs', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'team-local',
			'--frontend=react',
			'--auth=cookie',
			'--cache=redis',
			'--queue=redis',
			'--no-docker',
			'--yes',
		]);

		expect(existsSync(join(app, 'docker-compose.yml'))).toBe(false);
		expect(existsSync(join(app, 'docker/postgres-init/01-strata-app-role.sql'))).toBe(false);
		expect(existsSync(join(app, 'db/ensure-postgres-app-role.sql'))).toBe(true);
		const ensureSql = await readFile(join(app, 'db/ensure-postgres-app-role.sql'), 'utf8');

		expect(ensureSql).toContain('already-existing volume');
		expect(ensureSql).toContain('ALTER ROLE "strata_app" WITH LOGIN PASSWORD');
		expect(ensureSql).toContain(
			'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public',
		);
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toMatch(
			/^DATABASE_URL=postgresql:\/\/strata_app:dev-strata-app-change-me@localhost:5432\/team_local$/m,
		);
		expect(env).not.toMatch(/^DATABASE_URL=postgresql:\/\/postgres:/m);
		expect(env).toContain(
			'MIGRATION_DATABASE_URL=postgresql://postgres:dev-postgres-change-me@localhost:5432/team_local',
		);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('off (local installs)');
		expect(readme).toContain('Use local installs for Postgres, Redis');
		expect(readme).not.toContain('docker compose up -d');
	});

	test('--docker-services=postgres writes only postgres', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'team-pg',
			'--cache=redis',
			'--queue=redis',
			'--docker-services=postgres',
			'--yes',
		]);

		const compose = await readFile(join(app, 'docker-compose.yml'), 'utf8');

		expect(compose).toContain('postgres:');
		expect(compose).not.toContain('redis:');
		expect(compose).not.toContain('adminer:');
	});

	test('--docker-services=postgres,adminer writes Adminer next to Postgres', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'team-pg-ui',
			'--cache=redis',
			'--queue=redis',
			'--docker-services=postgres,adminer',
			'--yes',
		]);

		const compose = await readFile(join(app, 'docker-compose.yml'), 'utf8');

		expect(compose).toContain('postgres:');
		expect(compose).toContain('adminer:');
		expect(compose).toContain('ADMINER_DEFAULT_SERVER: postgres');
		expect(compose).not.toContain('redis:');
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('Adminer: http://localhost:8080');
		expect(readme).toContain('password `dev-postgres-change-me`');
		expect(readme).toContain('skips FORCE RLS');
	});

	test('example app maps retain distinct React hobby, team and enterprise capabilities', () => {
		expect(exampleAppLayers('strata-hobby').frontend).toBe('react');
		expect(exampleAppLayers('strata-team').frontend).toBe('react');
		expect(exampleAppLayers('strata-enterprise').frontend).toBe('react');
		expect(exampleAppLayers('strata-enterprise').tenancy).toBe('rls');
		expect(exampleAppLayers('strata-enterprise').auth).toBe('cookie-token');
		expect(exampleAppLayers('strata-hobby').docker.services.adminer).toBe(false);
		expect(exampleAppLayers('strata-team').docker.services.adminer).toBe(false);
		expect(exampleAppLayers('strata-enterprise').docker.services.adminer).toBe(false);
		expect('database' in defaultLayers()).toBe(false);
	});

	test('--tenancy=rls writes a tenant table', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['tenant-rls', '--auth=cookie', '--tenancy=rls', '--yes']);

		const schema = await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8');

		expect(schema).toContain('CREATE TABLE IF NOT EXISTS tenant');
		expect(schema).toContain('tenant_id');
		expect(schema).not.toContain('plan TEXT');
		expect(schema).not.toContain('region TEXT');
		const seed = await readFile(join(app, 'src/db/seed.ts'), 'utf8');

		expect(seed).not.toContain('slug, plan, region');
		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).not.toContain('TENANCY_DRIVER=');
		expect(await readFile(join(app, 'src/config/app.ts'), 'utf8')).toContain('"tenancy": "rls"');
	});

	test('postgres rls writes a tenant table and keeps the database name from DATABASE_URL', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'acme',
			'--frontend=react',
			'--auth=cookie-token',
			'--tenancy=rls',
			'--saml',
			'--yes',
		]);

		const schema = await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8');

		expect(schema).toContain('CREATE TABLE IF NOT EXISTS tenant');
		expect(schema).not.toContain('ALTER TABLE notes FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('ALTER TABLE users FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('ALTER TABLE sessions FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('ALTER TABLE api_tokens FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('PRIMARY KEY (tenant_id, user_id)');
		expect(schema).toContain('LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$');
		expect(schema).toContain('REFERENCES workspace_memberships (tenant_id, user_id)');
		expect(schema).toContain('ALTER TABLE auth_one_time_tokens FORCE ROW LEVEL SECURITY');
		expect(schema).toContain('owner_tenant_id = (SELECT app_current_tenant_id())');
		expect(schema).toContain('CREATE INDEX idx_sessions_owner_tenant ON sessions(owner_tenant_id)');
		expect(schema).toContain(
			'CREATE INDEX idx_auth_one_time_tokens_owner_tenant ON auth_one_time_tokens(owner_tenant_id)',
		);
		expect(schema).toContain('auth_saml_assertions');
		const seedSource = await readFile(join(app, 'src/db/seed.ts'), 'utf8');

		const seedFn = seedSource.slice(seedSource.indexOf('export async function seed'));

		expect(seedFn).toContain('bootstrapApp({ migrate: false, mode: "command", environment })');
		expect(seedFn).toContain('const invoke = app.operations');
		expect(seedFn).toContain('if (!invoke)');
		expect(seedFn).toContain('return database.transaction(writeSeed)');
		expect(seedFn).not.toContain('kind:"bypass"');
		expect(seedFn.indexOf('await assertRlsLiveDatabaseRole(environment')).toBeLessThan(
			seedFn.indexOf('const invoke = app.operations'),
		);
		const authModule = await generatedAuthSource(app);

		// Password checks, admission, locks, token grants and account writes are workflows.
		expect(authModule).toContain('kernel.route(controller.loginWithToken,');
		expect(authModule).toContain('kernel.route(controller.loginWithCookie,');
		expect(authModule).toContain(
			'POST: kernel.route(sso.completeSaml, { identity: true, csrf: "exempt", openApi: {',
		);
		expect(authModule).toContain('summary: "Complete SAML sign-in"');
		expect(authModule).toContain('"application/x-www-form-urlencoded": { schema:');
		expect(authModule).not.toContain('createOAuthStateCookie');
		expect(authModule).not.toMatch(
			/authenticatePasswordAccount|reserveCredential|runAuthWrite|grantTokenAbilities|\.model\(/,
		);
		expect(authModule).not.toContain('signJwt');
		expect(authModule).not.toContain('FROM users');
		expect(authModule).not.toContain('INTO users');
		expect(authModule).not.toContain('INTO api_tokens');
		const authServices = await readFile(join(app, 'src/bootstrap/auth.ts'), 'utf8');

		expect(authServices).toContain('accountProvider(accounts, { ...authConfig');
		expect(authServices).toContain('workspaceGrants,');
		expect(authServices).not.toContain('createPersistentAuthManager');
		expect(existsSync(join(app, 'src/bootstrap/ensureDatabase.ts'))).toBe(true);
		const ensure = await readFile(join(app, 'src/bootstrap/ensureDatabase.ts'), 'utf8');

		// The database name must come from DATABASE_URL, never a hardcoded rename.
		expect(ensure).toContain('databaseEnvironment(options.environment ?? process.env)');
		expect(ensure).toContain('const connection = databaseOptions(environment)');
		expect(ensure).toContain('runtimeUrl: connection.url');
		const databaseSource = await readFile(join(app, 'src/bootstrap/database.ts'), 'utf8');

		const probe = join(app, 'src/bootstrap/database.contract.ts');

		// Bind the generated resolver to the real workspace implementations without installing an app.
		await writeFile(
			probe,
			databaseSource
				.replace(
					'"@getstrata/bootstrap/databaseCommands"',
					JSON.stringify(join(repoRoot, 'src/bootstrap/databaseCommands.ts')),
				)
				.replace(
					'"@getstrata/core/runtime/appEnv"',
					JSON.stringify(join(repoRoot, 'src/core/runtime/appEnv.ts')),
				),
		);
		const { databaseOptions } = await import(probe);

		const selectedUrl = 'postgresql://runtime:fixture@127.0.0.1:1/explicit_runtime';

		expect(databaseOptions({ APP_ENV: 'production', DATABASE_URL: selectedUrl })).toMatchObject({
			url: selectedUrl,
		});
		expect(
			databaseOptions({
				APP_ENV: 'production',
				DATABASE_URL: 'postgresql://runtime:fixture@127.0.0.1:1/other_database',
				APP_DATABASE_URL: selectedUrl,
			}),
		).toMatchObject({ url: selectedUrl });
		expect(ensure).not.toContain('acme_test');
		expect(ensure).not.toMatch(/url\.pathname\s*=/);
		const createApp = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(createApp).toContain(
			'migrations: { directory: "src/db/migrations", runtimeGrants, initializeLocalWorkspace: true }',
		);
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
		expect(existsSync(join(app, 'db/ensure-postgres-app-role.sql'))).toBe(true);
		expect(existsSync(join(app, 'docker/postgres-init/01-strata-app-role.sql'))).toBe(false);
		// RLS migrations grant the runtime role what src/db/runtimeGrants.ts declares.
		expect(createApp).toContain(
			'migrations: { directory: "src/db/migrations", runtimeGrants, initializeLocalWorkspace: true }',
		);
		expect(existsSync(join(app, 'src/db/fresh.ts'))).toBe(false);
		expect(existsSync(join(app, 'src/db/rollback.ts'))).toBe(false);
	});

	test('postgres rls with docker still ships repeatable SQL and a NOBYPASSRLS URL', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'acme-docker',
			'--frontend=react',
			'--auth=cookie',
			'--tenancy=rls',
			'--docker',
			'--yes',
		]);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toMatch(
			/^DATABASE_URL=postgresql:\/\/strata_app:dev-strata-app-change-me@localhost:5432\/acme_docker$/m,
		);
		expect(env).not.toMatch(/^DATABASE_URL=postgresql:\/\/postgres:/m);
		const init = await readFile(join(app, 'db/ensure-postgres-app-role.sql'), 'utf8');

		expect(existsSync(join(app, 'docker/postgres-init'))).toBe(false);
		expect(init).toContain('already-existing volume');
		expect(init).toContain("WHEN 'failed_job' THEN NULL");
		expect(init).toContain("WHEN 'tenant' THEN NULL");
		const site = await readFile(join(app, 'src/http/controllers/HomeController.ts'), 'utf8');

		expect(site).not.toContain('/health');
		const healthBootstrap = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(healthBootstrap).toContain('migrations: { directory: "src/db/migrations"');
		expect(await readFile(join(app, 'README.md'), 'utf8')).toContain(
			'until all migrations in the deployed code are recorded',
		);
		expect(healthBootstrap).toContain('applicationRoutes({ api: apiRoutes, web: webRoutes })');
		expect(healthBootstrap).not.toContain('runWithMigrationBypass');
		expect(site).not.toContain('runWithMigrationBypass');
	});

	test('cookie extras write MFA schema, verify views, and a SCIM module', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'extras-app',
			'--frontend=react',
			'--auth=cookie',
			'--mfa',
			'--email-verification',
			'--scim',
			'--yes',
		]);

		const schema = await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8');

		expect(schema).toContain('mfa_secret');
		expect(schema).toContain('mfa_enabled');
		expect(existsSync(join(app, 'resources/js/Pages/Auth/MfaChallenge.tsx'))).toBe(true);
		expect(existsSync(join(app, 'resources/js/Pages/Auth/VerifyEmail.tsx'))).toBe(true);
		// The account workflows own the pending MFA proof; the app no longer carries a helper.
		expect(existsSync(join(app, 'src/bootstrap/pendingMfa.ts'))).toBe(false);
		const scim = await generatedScimSource(app);

		expect(scim).toContain('/scim/v2/Users');
		expect(scim).toContain('kernel.route(controller.dispatch,');
		expect(scim).toContain('{ scim, csrf: "exempt" }');
		expect(scim).toContain('const scim = [kernel.scimThrottle(');
		const auth = await generatedAuthSource(app);

		expect(auth).toContain('/register');
		expect(auth).toContain('/forgot-password');
		expect(auth).toContain('/email/verify');
		// The browser workflow answers an MFA account with the challenge redirect and its proof.
		expect(auth).toContain('extends AccountWebController');
		expect(auth).toContain('kernel.route(controller.completeMfaChallenge,');
		expect(auth).toContain('kernel.route(controller.enrollMfa,');
		expect(auth).not.toMatch(/pendingMfa|revokeUserSessions|events\.record\(/);
		expect(auth).toContain(
			'kernel.route(controller.enrollMfa, { surface: "web", auth: "verified", passwordConfirm: true, identity: true })',
		);
		expect(auth).toMatch(
			/"\/reset-password":\s*\{[\s\S]*?kernel\.route\(controller\.showResetPassword,\s*\{ surface: "web", signed: true, identity: true \}\)/,
		);
		expect(auth).toContain(
			'kernel.route(controller.resetPassword, { surface: "web", signed: true, identity: true })',
		);
		expect(auth).toContain('kernel.route(controller.verifyEmail,');
		const createApp = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(createApp).not.toContain('createMetricsRoutes');
	});

	test('generated SCIM, auth, and seed use User and ApiToken models', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'model-app',
			'--frontend=react',
			'--auth=cookie-token',
			'--tenancy=rls',
			'--scim',
			'--mfa',
			'--yes',
		]);

		const scim = await generatedScimSource(app);

		expect(scim).toContain('this.dispatch = services.scim');
		expect(scim).toContain('resolveTenant: services.config.scimTenantForToken');
		expect(scim).toContain('kernel.route(controller.dispatch, { scim, csrf: "exempt" })');
		expect(scim).toContain(
			'"/scim/v2/Users/:id": { GET: dispatch, PUT: dispatch, PATCH: dispatch, DELETE: dispatch }',
		);
		expect(scim).not.toContain('database.model(');
		expect(scim).not.toContain('FROM users');
		const schema = await readFile(join(app, 'src/db/migrations/0001_starter_schema.ts'), 'utf8');

		expect(schema).toContain('CREATE TABLE IF NOT EXISTS auth_scim_profiles');
		expect(schema).toContain('FORCE ROW LEVEL SECURITY');

		const auth = await generatedAuthSource(app);

		// Account, token and one-time token rows are written by the package workflows.
		expect(auth).not.toMatch(/\.model\((?:User|ApiToken|AuthOneTimeToken)\)/);
		expect(auth).toContain('kernel.route(controller.loginWithToken,');
		expect(auth).toContain('identity: true');
		expect(auth).toContain('kernel.route(controller.register,');
		expect(auth).toContain('body: accountRequestContracts.register');
		expect(auth).toContain('body: accountRequestContracts.login');
		expect(auth).toContain('extends AccountApiController');
		expect(auth).toContain('extends AccountWebController');
		expect(auth).toContain(
			'kernel.route(controller.enrollMfa, { surface: "web", auth: "verified", passwordConfirm: true, identity: true })',
		);
		expect(auth).toMatch(
			/"\/reset-password":\s*\{[\s\S]*?kernel\.route\(controller\.showResetPassword,\s*\{ surface: "web", signed: true, identity: true \}\)/,
		);
		expect(auth).toContain(
			'kernel.route(controller.resetPassword, { surface: "web", signed: true, identity: true })',
		);
		expect(auth).toMatch(
			/"\/api\/v1\/auth\/reset-password":\s*\{\s*POST:\s*kernel\.route\(controller\.resetPassword,\s*\{ signed: \["\/reset-password"\], identity: true, openApi: \{\s*summary: "Complete a password reset"/,
		);
		expect(auth).not.toContain('isValidEmail');
		expect(auth).not.toContain('hasFreshPasswordConfirmation');
		expect(auth).not.toContain('FROM users');
		expect(auth).not.toContain('INTO users');
		expect(auth).not.toContain('INTO api_tokens');
		expect(auth).not.toContain('INTO auth_one_time_tokens');

		const composition = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(composition).toContain('import { auth } from "./auth.ts";');

		const directory = await readFile(join(app, 'src/bootstrap/authDirectory.ts'), 'utf8');

		expect(directory).toContain('defineAccountDirectory({');
		expect(directory).toContain('model: User,');
		expect(directory).toContain('tokenModel: ApiToken,');
		expect(directory).not.toContain('database.model(');
		expect(directory).not.toContain('hashApiToken');
		expect(directory).not.toContain('lockForUpdate');
		expect(directory).not.toContain('user.get(');
		expect(directory).not.toMatch(/JOIN|FROM users|FROM api_tokens/);
		const seed = await readFile(join(app, 'src/db/seed.ts'), 'utf8');

		expect(seed).toContain('await factory.create({');
		expect(seed).toContain('createUserFactory');
		expect(seed).toContain('users.where(emailWhere(email)).first()');
		expect(seed).not.toContain('INSERT INTO users');
		expect(seed).not.toContain('INSERT INTO notes');

		const userModel = await readFile(join(app, 'src/models/User.ts'), 'utf8');

		expect(userModel).toMatch(
			/static \$hidden = \["password",\s*"email_lookup",\s*"mfa_secret",\s*"mfa_recovery_codes",\s*"mfa_last_totp_step"\]/,
		);
		expect(userModel).toContain('static $timestamps = false');
		expect(userModel).toContain('tenant_id');
		expect(existsSync(join(app, 'src/models/ApiToken.ts'))).toBe(true);
		expect(existsSync(join(app, 'src/models/AuthOneTimeToken.ts'))).toBe(true);
	});

	test('metrics extra writes GET /metrics and a token', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['metrics-app', '--metrics', '--yes']);

		const createApp = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

		expect(createApp).toContain('defineApp({');
		const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

		expect(config).toContain('"metrics": true');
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
		expect(env).not.toContain('JWT_SECRET=');

		const auth = await generatedAuthSource(app);

		expect(auth).toContain('/api/v1/auth/register');
		expect(auth).toContain('/api/v1/auth/forgot-password');
		expect(auth).toContain('body: accountRequestContracts.register');
		expect(auth).toContain('kernel.route(controller.loginWithToken,');
		expect(auth).toContain('body: accountRequestContracts.token');
		expect(auth).toContain('extends AccountApiController');
		expect(auth).toMatch(
			/"\/api\/v1\/auth\/reset-password":\s*\{\s*POST:\s*kernel\.route\(controller\.resetPassword,\s*\{ signed: true, identity: true, openApi: \{\s*summary: "Complete a password reset"/,
		);
		expect(existsSync(join(app, 'resources/js/Pages/Auth/Login.tsx'))).toBe(false);
	});

	test('refuses an existing directory without --force', async () => {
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

		expect(documented.size).toBeGreaterThan(20);

		for (const option of documented) {
			let message = '';

			try {
				parseCreateStrataArgs(['', option]);
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}

			expect(message, option).not.toContain('Unknown option');
		}

		expect(parseCreateStrataArgs(['', '-h']).help).toBe(true);
		for (const removed of ['--extras', '--corporate']) {
			expect(() => parseCreateStrataArgs(['', removed]), removed).toThrow('Unknown option');
		}
	});

	test('prints help and exits 0', async () => {
		const result = await run(['--help'], await tempDir());

		expect(result.code).toBe(0);
		expect(result.logs).toEqual([usage()]);
	});

	test('creates a project and prints the compose and Adminer next steps', async () => {
		const root = await tempDir();

		const result = await run(['ui-app', '--docker-services=postgres,adminer', '--yes'], root);

		expect(result.errors).toEqual([]);
		expect(result.code).toBe(0);
		expect(existsSync(join(root, 'ui-app/strata.layers.json'))).toBe(true);
		expect(result.logs).toContain('  cd ui-app');
		expect(result.logs.some((line) => line.trim().startsWith('docker compose'))).toBe(true);
		expect(result.logs).toContain('  Adminer: http://localhost:8080');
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
			cmd: ['bun', 'packages/strata-starter/cli.ts', '--help'],
			cwd: repoRoot,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.exitCode).toBe(0);
		const out = result.stdout.toString();

		expect(out).toContain('create-strata');
		expect(out).toContain('--frontend');
		expect(out).toContain('--api-tokens');
		expect(out).not.toContain('--auth');
		expect(out).toContain('--docker');
		expect(out).toContain('adminer');
		expect(out).not.toContain('--kit');
		expect(out).not.toMatch(LEGACY_APP_NAME);
	});

	test('scaffolds with --yes', async () => {
		const root = await tempDir();

		const result = Bun.spawnSync({
			cmd: ['bun', join(repoRoot, 'packages/strata-starter/cli.ts'), 'cli-hobby', '--yes'],
			cwd: root,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.exitCode).toBe(0);
		const out = result.stdout.toString();

		expect(out).toContain('bun run db:migrate');
		expect(out).toContain('bun run dev');
		expect(out).toContain('docker=local');
		expect(out).not.toContain('docker compose up -d');
		expect(existsSync(join(root, 'cli-hobby/src/bootstrap/createApp.ts'))).toBe(true);
	});

	test('scaffolds HTML with --no-docker', async () => {
		const root = await tempDir();

		const result = Bun.spawnSync({
			cmd: [
				'bun',
				join(repoRoot, 'packages/strata-starter/cli.ts'),
				'cli-team-local',
				'--frontend',
				'react',
				'--cache',
				'redis',
				'--queue',
				'redis',
				'--no-docker',
				'--yes',
			],
			cwd: root,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.exitCode).toBe(0);
		const out = result.stdout.toString();

		expect(out).toContain('docker=local');
		expect(out).toContain('Point env at local postgres, redis');
		expect(existsSync(join(root, 'cli-team-local/docker-compose.yml'))).toBe(false);
	});

	test('fully specified API extras skip the picker without disabling administrator capabilities', async () => {
		const layers = await promptLayers(
			parseCreateStrataArgs([
				'demo',
				'--frontend=api',
				'--no-scim',
				'--no-metrics',
				'--no-billing',
				'--no-webhooks',
				'--no-docker',
			]),
			scriptedPrompter({
				select: ['none', 'array', 'sync', 'log'],
				onMultiSelect: () => {
					throw new Error('All optional extras were specified');
				},
			}),
		);

		expect(layers.auth).toBe('token');
		expect(layers.registration).toBe(false);
		expect(layers.extras).toMatchObject({
			mfa: true,
			emailVerification: true,
			scim: false,
			metrics: false,
			billing: false,
			webhooks: false,
		});
	});

	test('wizard derives API tokens without asking for credentials', async () => {
		const layers = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
			}),
		);

		expect(layers.frontend).toBe('api');
		expect(layers.auth).toBe('token');
		expect(layers.docker.enabled).toBe(false);
		expect(layers.extras).toEqual({
			mfa: true,
			emailVerification: true,
			scim: false,
			metrics: false,
			oauthGithub: false,
			oidc: false,
			saml: false,
			billing: false,
			webhooks: false,
		});
	});

	test.each([false, true])('React wizard supports external API clients: %s', async (enabled) => {
		const layers = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['react', 'none', 'array', 'sync', 'log', 'local'],
				confirm: [enabled],
				multiSelect: [[]],
			}),
		);

		expect(layers.auth).toBe(enabled ? 'cookie-token' : 'cookie');
	});

	for (const mode of ['docker', 'mix'] as const) {
		for (const adminer of [false, true]) {
			test(`Adminer is offered once for postgres/${mode}, accepted=${adminer}`, async () => {
				const confirmations: string[] = [];

				const adminerDefaults: Array<boolean | undefined> = [];

				const layers = await promptLayers(
					parseCreateStrataArgs(['adminer-choice']),
					scriptedPrompter({
						select: ['react', 'none', 'array', 'sync', 'smtp', mode],
						multiSelect: [[]],
						confirm: mode === 'docker' ? [false, adminer] : [false, true, false, adminer],
						onConfirm: (message, defaultValue) => {
							confirmations.push(message);

							if (message.includes('Adminer')) {
								adminerDefaults.push(defaultValue);
							}
						},
					}),
				);

				expect(confirmations.filter((message) => message.includes('Adminer'))).toHaveLength(1);
				expect(adminerDefaults).toEqual([false]);
				expect(layers.docker.services.postgres).toBe(true);
				expect(layers.docker.services.mailpit).toBe(mode === 'docker');
				expect(layers.docker.services.adminer).toBe(adminer);
				expect(layers.docker.services.redis).toBe(false);
			});
		}
	}

	test('Adminer is not offered for a local postgres database in mix mode', async () => {
		const confirmations: string[] = [];

		const layers = await promptLayers(
			parseCreateStrataArgs(['adminer-local']),
			scriptedPrompter({
				select: ['react', 'none', 'array', 'sync', 'smtp', 'mix'],
				multiSelect: [[]],
				confirm: [false, false, true],
				onConfirm: (message) => confirmations.push(message),
			}),
		);

		expect(confirmations.some((message) => message.includes('Adminer'))).toBe(false);
		expect(layers.docker.services.adminer).toBe(false);
		expect(layers.docker.services.postgres).toBe(false);
		expect(layers.docker.services.mailpit).toBe(true);
	});
	test('Adminer CLI and README start its debug profile for postgres', async () => {
		const root = await tempDir();

		const result = Bun.spawnSync({
			cmd: [
				'bun',
				join(repoRoot, 'packages/strata-starter/cli.ts'),
				'adminer-guide',
				'--docker-services=postgres,adminer',
				'--yes',
			],
			cwd: root,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toContain('docker compose --profile debug up -d');
		const readme = await readFile(join(root, 'adminer-guide/README.md'), 'utf8');

		expect(readme).toContain('docker compose --profile debug up -d');
		expect(readme).toContain('database `adminer_guide`');
		expect(readme).toContain('plain `docker compose up -d` does not start Adminer');
	});

	test('wizard can choose local tools or a docker mix', async () => {
		const local = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['react', 'none', 'redis', 'redis', 'log', 'local'],
				confirm: [false],
				multiSelect: [[]],
			}),
		);

		expect(local.docker.enabled).toBe(false);

		const mix = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['react', 'none', 'redis', 'redis', 'log', 'mix'],
				multiSelect: [[]],
				confirm: [false, true, false, true],
			}),
		);

		expect(mix.docker.services.postgres).toBe(true);
		expect(mix.docker.services.redis).toBe(false);
		expect(mix.docker.services.adminer).toBe(true);

		const dbLocal = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['react', 'none', 'redis', 'redis', 'log', 'mix'],
				multiSelect: [[]],
				confirm: [false, false, true],
			}),
		);

		expect(dbLocal.docker.services.postgres).toBe(false);
		expect(dbLocal.docker.services.redis).toBe(true);
		expect(dbLocal.docker.services.adminer).toBe(false);
	});

	test('wizard enables SCIM independently of permanent account capabilities', async () => {
		const layers = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['react', 'none', 'array', 'sync', 'log', 'local'],
				confirm: [false],
				multiSelect: [['scim']],
			}),
		);

		expect(layers.extras.mfa).toBe(true);
		expect(layers.extras.scim).toBe(true);
		expect(layers.extras.emailVerification).toBe(true);
		expect(layers.extras.metrics).toBe(false);
	});

	test('API extras include account services and omit browser features', async () => {
		let extraValues: string[] = [];

		const layers = await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [['metrics']],
				onMultiSelect: (_message, values) => {
					extraValues = values;
				},
			}),
		);

		expect(extraValues).toEqual(['scim', 'metrics', 'billing', 'webhooks']);
		expect(layers.extras.mfa).toBe(true);
		expect(layers.extras.scim).toBe(false);
		expect(layers.extras.emailVerification).toBe(true);
		expect(layers.extras.metrics).toBe(true);
	});

	test('wizard extras skip items already set by flags', async () => {
		let extraValues: string[] = [];

		const layers = await promptLayers(
			parseCreateStrataArgs(['demo', '--no-metrics']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
				onMultiSelect: (_message, values) => {
					extraValues = values;
				},
			}),
		);

		expect(extraValues).toEqual(['scim', 'billing', 'webhooks']);
		expect(layers.extras.metrics).toBe(false);
		expect(layers.extras.billing).toBe(false);
		expect(layers.extras.webhooks).toBe(false);

		extraValues = [];
		const cookie = await promptLayers(
			parseCreateStrataArgs(['demo', '--no-metrics', '--api-tokens']),
			scriptedPrompter({
				select: ['react', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
				onMultiSelect: (_message, values) => {
					extraValues = values;
				},
			}),
		);

		expect(cookie.auth).toBe('cookie-token');
		expect(extraValues).toEqual(['scim', 'oauthGithub', 'oidc', 'saml', 'billing', 'webhooks']);
		expect(cookie.extras.metrics).toBe(false);

		await promptLayers(
			parseCreateStrataArgs(['demo', '--no-metrics']),
			scriptedPrompter({
				select: ['react', 'none', 'array', 'sync', 'log', 'local'],
				confirm: [false],
				multiSelect: [[]],
				onMultiSelect: (_message, values) => {
					extraValues = values;
				},
			}),
		);
		expect(extraValues).toEqual(['scim', 'oauthGithub', 'oidc', 'saml', 'billing', 'webhooks']);

		const allFlagged = await promptLayers(
			parseCreateStrataArgs(['demo', '--mfa', '--email-verification', '--scim', '--metrics']),
			scriptedPrompter({
				select: ['react', 'none', 'array', 'sync', 'log', 'local'],
				confirm: [false],
				multiSelect: [[]],
			}),
		);

		expect(allFlagged.extras).toEqual({
			mfa: true,
			emailVerification: true,
			scim: true,
			metrics: true,
			oauthGithub: false,
			oidc: false,
			saml: false,
			billing: false,
			webhooks: false,
		});
	});

	test('token auth offers JSON MFA without browser pages', async () => {
		let extraValues: string[] = [];

		await promptLayers(
			parseCreateStrataArgs(['demo']),
			scriptedPrompter({
				select: ['api', 'none', 'array', 'sync', 'log', 'local'],
				multiSelect: [[]],
				onMultiSelect: (_message, values) => {
					extraValues = values;
				},
			}),
		);
		expect(extraValues).toEqual(['scim', 'metrics', 'billing', 'webhooks']);
	});

	appTest('generated bootstrap awaits module registration before starter boot', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'probe-providers',
			'--frontend=api',
			'--auth=token',
			'--yes',
		]);

		const repo = repoRoot;

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
		};

		pkg.dependencies['@getstrata/core'] = `file:${join(repo, 'packages/strata-core')}`;
		pkg.dependencies['@getstrata/bootstrap'] = `file:${join(repo, 'packages/strata-bootstrap')}`;
		pkg.dependencies['@getstrata/cli'] = `file:${join(repo, 'packages/strata-cli')}`;
		await Bun.write(join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

		const probeDir = join(app, 'src/modules/probe');

		await mkdir(probeDir, { recursive: true });
		await writeFile(
			join(probeDir, 'index.ts'),
			`import { createServiceToken } from "@getstrata/core/contracts/token";
import { CORE_POLICY_REGISTRY_TOKEN } from "@getstrata/bootstrap/config";
import type { AppModule } from "@getstrata/bootstrap/contracts";
import type { ServiceProvider } from "@getstrata/core/contracts/di";

export const PROBE_REGISTER_TOKEN = createServiceToken<string>("probe.module.register.token");
let closed=false;
export const isProbeClosed=()=>closed;
export const events:string[]=[];
export const PROBE_BOOT_TOKEN = createServiceToken<string>("probe.module.boot.token");

const probeProvider: ServiceProvider = {
  name: "probe.provider",
  async register({ container, onCleanup }) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    onCleanup(() => { closed=true; });
    events.push("register");
    container.singleton(PROBE_REGISTER_TOKEN, () => "module-provider-register");
  },
  async boot({ container }) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const gate = container.resolve(CORE_POLICY_REGISTRY_TOKEN);
    gate.register("probe", { view: () => true });
    container.singleton(PROBE_BOOT_TOKEN, () => "module-provider-boot");
  },
};

const probeModule: AppModule = {
  name: "probe",
  providers: [probeProvider],
};

export default probeModule;
`,
		);

		const compositionPath = join(app, 'src/bootstrap/createApp.ts');

		const composition = await readFile(compositionPath, 'utf8');

		await writeFile(
			compositionPath,
			'import { events } from "../modules/probe/index.ts";\n' +
				composition.replace(
					'  ...config,',
					`  ...config,
  providers:[{name:"fixture.starter-boot-order",setup(){},boot(){
    if(!events.includes("register"))throw new Error("starter boot ran before module registration");
    events.push("starter-boot");
  }}],`,
				),
		);

		installGeneratedAppDependencies(app);

		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'api';
		process.env.AUTH_DEV_HEADERS = 'true';
		process.env.TENANCY_DRIVER = 'none';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';

		try {
			const { bootstrapApp } = await import(`${join(app, 'src/bootstrap/createApp.ts')}`);

			const { PROBE_BOOT_TOKEN, PROBE_REGISTER_TOKEN, isProbeClosed, events } = await import(
				`${join(probeDir, 'index.ts')}`
			);

			// Compare identities within the installed consumer, not against the source checkout.
			const { ConfigStore } = await import(
				createRequire(join(app, 'package.json')).resolve('@getstrata/bootstrap/contracts')
			);

			const { context } = await bootstrapApp({ migrate: false });

			expect(events).toContain('starter-boot');
			expect(context.container.resolve(PROBE_REGISTER_TOKEN)).toBe('module-provider-register');
			expect(context.container.resolve(PROBE_BOOT_TOKEN)).toBe('module-provider-boot');
			expect(context.config).toBeInstanceOf(ConfigStore);
			context.config.set('generator.probe', 'shared-store');
			expect(context.config.getRequired('generator.probe')).toBe('shared-store');
			expect(() => context.config.getRequired('generator.missing')).toThrow(
				'Config key "generator.missing" is not defined.',
			);
			await context.dispose();
			expect(isProbeClosed()).toBe(true);
		} finally {
			process.chdir(repoRoot);
		}
	});

	appTest('generated metrics read the migrated outbox instead of creating one', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'metrics-runtime-boot',
			'--frontend=api',
			'--auth=token',
			'--metrics',
			'--yes',
		]);

		const packagePath = join(app, 'package.json');

		const pkg = JSON.parse(await readFile(packagePath, 'utf8'));

		for (const name of ['core', 'bootstrap', 'cli']) {
			pkg.dependencies[`@getstrata/${name}`] = `file:${join(repoRoot, `packages/strata-${name}`)}`;
		}

		await writeFile(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);
		installGeneratedAppDependencies(app);
		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'api';
		process.env.AUTH_DEV_HEADERS = 'true';
		process.env.TENANCY_DRIVER = 'none';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';
		process.env.METRICS_TOKEN = 'generated-metrics-fixture';
		const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

		let context: Awaited<ReturnType<typeof bootstrapApp>>['context'] | undefined;

		let server: NonNullable<Awaited<ReturnType<typeof bootstrapApp>>['server']> | undefined;

		try {
			const boot = await bootstrapOnFreePort(bootstrapApp, {
				migrate: true,
				mode: 'http',
				server: { native: { hostname: '127.0.0.1' } },
				runtimeMetrics: { outbox: {}, failedJobs: {} },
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
			await context.drain();
			await context.dispose();
			// Invalid runtime options must also follow the generated startup cleanup path.
			await expect(
				bootstrapApp({ runtimeMetrics: { failedJobs: { sampleLimit: 0 } } }),
			).rejects.toThrow();
		} finally {
			server?.stop(true);
			await context?.dispose();
		}
	});

	appTest('API app boots and answers GET /health', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, ['boot-hobby', '--frontend=api', '--auth=token', '--yes']);

		const repo = repoRoot;

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
		};

		pkg.dependencies['@getstrata/core'] = `file:${join(repo, 'packages/strata-core')}`;
		pkg.dependencies['@getstrata/bootstrap'] = `file:${join(repo, 'packages/strata-bootstrap')}`;
		pkg.dependencies['@getstrata/cli'] = `file:${join(repo, 'packages/strata-cli')}`;
		await Bun.write(join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

		installGeneratedAppDependencies(app);

		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'api';
		process.env.AUTH_DEV_HEADERS = 'true';
		process.env.TENANCY_DRIVER = 'none';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';

		try {
			const { bootstrapApp } = await import(`${join(app, 'src/bootstrap/createApp.ts')}`);

			// Unmigrated database: the process is up but must not enter rotation.
			const unmigrated = await bootstrapOnFreePort(bootstrapApp, {
				migrate: false,
				mode: 'http',
				server: { native: { hostname: '127.0.0.1' } },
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

			const boot = await bootstrapOnFreePort(bootstrapApp, {
				migrate: true,
				mode: 'http',
				server: { native: { hostname: '127.0.0.1' } },
			});

			await (await import(join(app, 'src/db/seed.ts'))).seed();
			const server = requiredServer(boot.server);

			try {
				const response = await fetch(`http://127.0.0.1:${server.port}/health`);

				expect(response.status).toBe(200);
				expect(await response.text()).toBe('ok');
				// Every starter has encryption rotation checkpoints, so ordinary rollback is refused.
				const { migrations } = await import(join(app, 'src/bootstrap/createApp.ts'));

				await expect(migrations.rollback({ ...process.env })).rejects.toThrow(
					'Encryption rotation checkpoints require explicit administrative archival.',
				);
				expect((await fetch(`http://127.0.0.1:${server.port}/health`)).status).toBe(200);
				const sql = new SQL(databaseUrl);

				try {
					await sql`DELETE FROM framework_migrations WHERE name = '0001_starter_schema'`;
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

		for (const auth of ['cookie', 'cookie-token']) {
			const app = generateFromArgs(root, [
				`views-${auth}`,
				'--frontend=react',
				`--auth=${auth}`,
				'--oidc',
				'--yes',
			]);

			expect(existsSync(join(app, 'src/lib/view.ts'))).toBe(false);
			const composition = await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8');

			expect(composition).toContain('defineApp({');
			const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

			expect(config).toContain('"frontend": "react"');
			expect(existsSync(join(app, 'src/bootstrap/providers/view.ts'))).toBe(false);
			const site = await readFile(join(app, 'src/http/controllers/HomeController.ts'), 'utf8');

			expect(site).toContain('constructor(private readonly views: ViewRenderer)');
			expect(site).not.toContain('container.resolve');
			const webRoutes = await readFile(join(app, 'src/routes/web.ts'), 'utf8');

			expect(webRoutes).toContain('resolve(CORE_VIEW_RENDERER_TOKEN)');
			expect(site).toContain('views.render(');
			expect(site).not.toContain('renderHtmx');

			if (auth === 'cookie') {
				const authModule = await generatedAuthSource(app);

				expect(authModule).toContain('new AuthWebController(authServices, views)');
				expect(authModule).toContain(
					'.namespace("auth", { headers: { "Cache-Control": "private, no-store" } })',
				);
				expect(authModule).toContain(
					'import { AccountWebController } from "@getstrata/bootstrap/auth/accountWebController";',
				);
				expect(authModule).not.toContain('views.render("auth/');
				expect(authModule).toContain('onThrottled: controller.registrationThrottled');
				expect(authModule).not.toContain('renderHtmx');
				expect(authModule).toContain(
					'GET: kernel.route(sso.startOidc, { identity: true, openApi: { summary: "Start OIDC sign-in", responses:',
				);
				expect(authModule).toContain(
					'GET: kernel.route(sso.completeOidc, { identity: true, openApi: { summary: "Complete OIDC sign-in",',
				);
			}
		}
	});

	appTest('generated RLS tenancy resolves repeated SCIM and authenticated requests', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'tenant-runtime',
			'--frontend=api',
			'--auth=cookie-token',
			'--tenancy=rls',
			'--scim',
			'--yes',
		]);

		const packagePath = join(app, 'package.json');

		const pkg = JSON.parse(await readFile(packagePath, 'utf8'));

		for (const name of ['core', 'bootstrap', 'cli']) {
			pkg.dependencies[`@getstrata/${name}`] = `file:${join(repoRoot, `packages/strata-${name}`)}`;
		}

		await writeFile(packagePath, JSON.stringify(pkg));
		await installPackedGeneratedApp(app);
		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		const databaseEnvironment = await isolatedRlsEnvironment(databaseUrl);

		Object.assign(process.env, {
			...databaseEnvironment,
			APP_ENV: 'local',
			FRONTEND_MODE: 'api',
			TENANCY_DRIVER: 'rls',
			AUTH_DEV_HEADERS: 'false',
			AUTH_BASIC_ENABLED: 'true',
			TENANT_DEV_HEADERS: 'true',
			SESSION_SECRET: 'dev-tenant-secret-at-least-32-characters',
			MAIL_DRIVER: 'log',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			FEATURE_SCIM: 'true',
			SCIM_BEARER_TOKEN: '',
			SCIM_TENANT_TOKENS: '1:fixture-first,2:fixture-second,999:fixture-missing',
			REDIS_URL: '',
		});
		const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

		const { User } = await import(join(app, 'src/models/User.ts'));

		const { hashPassword } = await import('@getstrata/core/auth/password');

		const boot = await bootstrapOnFreePort(bootstrapApp, {
			migrate: true,
			mode: 'http',
			server: { native: { hostname: '127.0.0.1' } },
		});

		let command: Awaited<ReturnType<typeof bootstrapApp>> | undefined;

		let run = fixtureRun(boot);

		const server = requiredServer(boot.server),
			origin = `http://127.0.0.1:${server.port}`;

		process.env.APP_URL = origin;
		try {
			expect(boot.operations).toBeUndefined();
			command = await bootstrapApp({ mode: 'command', migrate: false });

			if (!command.operations) {
				throw new Error('Missing fixture operations invocation.');
			}

			run = fixtureRun({ invoke: command.operations });
			await executeFixture(run, 'INSERT INTO tenant(slug) VALUES($1)', ['second']);
			const password = await hashPassword('Initial!Password123');

			const first = await run(async (database) =>
				database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).create(
					{ name: 'First' },
					{
						email: 'tenant-first@example.test',
						email_lookup: 'tenant-first@example.test',
						password,
						is_admin: false,
						tenant_id: 1,
					},
				),
			);

			const second = await run(async (database) =>
				database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).create(
					{ name: 'Second' },
					{
						email: 'tenant-second@example.test',
						email_lookup: 'tenant-second@example.test',
						password,
						is_admin: false,
						tenant_id: 2,
					},
				),
			);

			await executeFixture(
				run,
				"INSERT INTO workspace_memberships (tenant_id,user_id,role,status) VALUES (1,$1,'member','active'),(2,$2,'member','active') ON CONFLICT DO NOTHING",
				[first.get('id'), second.get('id')],
			);

			async function scim(token: string, path = 'Users', method = 'GET', payload?: object) {
				const response = await fetch(`${origin}/scim/v2/${path}`, {
					method,
					headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' },
					body: payload ? JSON.stringify(payload) : undefined,
				});

				const body: unknown = await response.json();

				if (!body || typeof body !== 'object' || Array.isArray(body)) {
					throw new Error('Expected SCIM object.');
				}

				return { status: response.status, body: body as Record<string, unknown> };
			}

			function resourceIds(value: unknown) {
				if (!Array.isArray(value)) {
					throw new Error('Expected SCIM Resources array.');
				}

				return value.map((item: unknown) => {
					if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string') {
						throw new Error('Expected SCIM resource identifier.');
					}

					return item.id;
				});
			}

			const schemas = ['urn:ietf:params:scim:schemas:core:2.0:User'];

			const firstScim = await scim('fixture-first', 'Users', 'POST', {
				schemas,
				userName: 'scim-first@example.test',
			});

			const secondScim = await scim('fixture-second', 'Users', 'POST', {
				schemas,
				userName: 'scim-second@example.test',
			});

			expect(firstScim.status).toBe(201);
			expect(secondScim.status).toBe(201);

			// SCIM cleans up its bound connection; later calls must use the registered pool safely.
			for (let round = 0; round < 3; round++) {
				const own = await scim('fixture-second');

				expect(own.status).toBe(200);
				expect(resourceIds(own.body.Resources)).toEqual([String(secondScim.body.id)]);
				expect((await scim('fixture-first', `Users/${secondScim.body.id}`)).status).toBe(404);
				const other = await scim('fixture-first');

				expect(other.status).toBe(200);
				expect(resourceIds(other.body.Resources)).toEqual([String(firstScim.body.id)]);
				expect((await scim('fixture-missing')).status).toBe(401);
				const protectedResponse = await fetch(`${origin}/api/user`, {
					headers: {
						authorization: `Basic ${btoa('tenant-second@example.test:Initial!Password123')}`,
						'x-tenant-id': '2',
					},
				});

				expect(protectedResponse.status).toBe(200);
				expect(await protectedResponse.json()).toMatchObject({ id: second.get('id') });
			}

			const outside = await fetch(`${origin}/api/user`, {
				headers: {
					'x-tenant-id': '1',
					authorization: `Basic ${btoa('tenant-second@example.test:Initial!Password123')}`,
				},
			});

			expect(outside.status).toBe(200);
			expect(await outside.json()).toMatchObject({ id: second.get('id') });
			const csrf = await jsonCsrfHeaders(origin);

			const refused = await fetch(`${origin}/api/v1/auth/tokens`, {
				method: 'POST',
				headers: { ...csrf.headers, 'x-tenant-id': '1' },
				body: JSON.stringify({
					email: 'tenant-second@example.test',
					password: 'Initial!Password123',
					abilities: ['workspace:manage'],
				}),
			});

			expect(refused.status).toBe(403);
			expect(await refused.json()).toMatchObject({
				error: 'Active workspace membership required.',
			});
			expect(await executeFixture(run, 'SELECT id FROM api_tokens')).toEqual([]);

			const created = await scim('fixture-second', 'Users', 'POST', {
				schemas,
				userName: 'tenant-created@example.test',
				displayName: 'Created',
			});

			expect(created.status).toBe(201);
			expect(
				(
					await run(async (database) =>
						database
							.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
							.where({ email: 'tenant-created@example.test' })
							.first(),
					)
				)?.get('tenant_id'),
			).toBe(2);
			expect(
				(
					await scim('fixture-first', `Users/${created.body.id}`, 'PUT', {
						schemas,
						userName: 'wrong@example.test',
						displayName: 'Wrong',
					})
				).status,
			).toBe(404);
			expect(
				(
					await run(async (database) =>
						database
							.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
							.where({ email: 'tenant-created@example.test' })
							.first(),
					)
				)?.get('email'),
			).toBe('tenant-created@example.test');
		} finally {
			await command?.context.dispose();
			await boot.context.dispose();
		}
	});

	appTest(
		'generated SCIM mutations reject unsupported changes without partial writes',
		async () => {
			for (const tenancy of ['none', 'rls'] as const) {
				const root = await tempDir();

				const app = generateFromArgs(root, [
					'scim-runtime',
					'--frontend=api',
					'--auth=cookie-token',
					`--tenancy=${tenancy}`,
					'--scim',
					'--yes',
				]);

				const packagePath = join(app, 'package.json');

				const pkg = JSON.parse(await readFile(packagePath, 'utf8'));

				for (const name of ['core', 'bootstrap', 'cli']) {
					pkg.dependencies[`@getstrata/${name}`] =
						`file:${join(repoRoot, `packages/strata-${name}`)}`;
				}

				await writeFile(packagePath, JSON.stringify(pkg));
				await installPackedGeneratedApp(app);
				process.chdir(app);
				const databaseUrl = await isolatedDatabaseUrl();

				const databaseEnvironment =
					tenancy === 'rls'
						? await isolatedRlsEnvironment(databaseUrl)
						: {
								...isolatedRuntimeEnvironment(databaseUrl),
								OPERATIONS_DATABASE_URL: '',
							};

				Object.assign(process.env, {
					...databaseEnvironment,
					APP_ENV: 'local',
					FRONTEND_MODE: 'api',
					TENANCY_DRIVER: tenancy,
					AUTH_DEV_HEADERS: 'false',
					SESSION_SECRET: 'dev-scim-secret-at-least-32-characters',
					MAIL_DRIVER: 'log',
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					FEATURE_SCIM: 'true',
					SCIM_BEARER_TOKEN: '',
					SCIM_TENANT_TOKENS: '1:fixture-scim-one,2:fixture-scim-two',
					REDIS_URL: '',
				});
				await prepareObserverFixture(app);
				const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

				const { User, fixtureObserverService } = await import(join(app, 'src/models/User.ts'));

				const { hashPassword } = await import('@getstrata/core/auth/password');

				let failObserver: 'update' | 'create' | 'delete' | undefined;

				let observedTargetId: number | undefined;

				const boot = await bootstrapOnFreePort(bootstrapApp, {
					migrate: true,
					services: [
						fixtureObserverService({
							updated(model: { get(key: string): unknown }) {
								if (failObserver === 'update' && model.get('id') === observedTargetId) {
									throw new Error('injected SCIM update observer failure');
								}
							},
							created(model: { get(key: string): unknown }) {
								if (
									failObserver === 'create' &&
									model.get('email') === 'rollback-created@example.test'
								) {
									throw new Error('injected SCIM create observer failure');
								}
							},
							deleted(model: { get(key: string): unknown }) {
								if (failObserver === 'delete' && model.get('id') === observedTargetId) {
									throw new Error('injected SCIM delete observer failure');
								}
							},
						}),
					],
					mode: 'http',
					server: { native: { hostname: '127.0.0.1' } },
				});

				let command: Awaited<ReturnType<typeof bootstrapApp>> | undefined;

				let run = fixtureRun(boot);

				const server = requiredServer(boot.server),
					origin = `http://127.0.0.1:${server.port}`;

				process.env.APP_URL = origin;
				try {
					if (tenancy === 'rls') {
						expect(boot.operations).toBeUndefined();
						command = await bootstrapApp({
							mode: 'command',
							migrate: false,
							services: [fixtureObserverService({})],
						});

						if (!command.operations) {
							throw new Error('Missing fixture operations invocation.');
						}

						run = fixtureRun({ invoke: command.operations });
					}

					// SCIM always authenticates a real tenant, including apps without ordinary tenant scoping.
					const missingTenant = await request('Users');

					expect(missingTenant.status).toBe(401);
					expect(missingTenant.body.detail).toBe('SCIM tenant not found.');

					if (tenancy !== 'rls') {
						await executeFixture(run, 'INSERT INTO tenant(slug) VALUES($1)', ['first']);
					}

					await executeFixture(run, 'INSERT INTO tenant(slug) VALUES($1)', ['second']);
					const password = await hashPassword('Initial!Password123');

					const neighbor = await run(async (database) =>
						database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).create(
							{ name: 'Neighbor' },
							{
								email: 'scim-neighbor@example.test',
								email_lookup: 'scim-neighbor@example.test',
								password,
								is_admin: false,
								tenant_id: 1,
							},
						),
					);

					async function request(
						path: string,
						method = 'GET',
						body?: unknown,
						token = 'fixture-scim-two',
					) {
						const response = await fetch(`${origin}/scim/v2/${path}`, {
							method,
							headers: {
								authorization: `Bearer ${token}`,
								'content-type': 'application/scim+json',
							},
							body: body === undefined ? undefined : JSON.stringify(body),
						});

						const text = await response.text();

						const parsed: unknown = text ? JSON.parse(text) : null;

						if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
							if (response.status === 204) {
								return {
									status: response.status,
									body: {} as Record<string, unknown>,
									contentType: response.headers.get('content-type'),
								};
							}

							throw new Error('Expected SCIM object response.');
						}

						return {
							status: response.status,
							body: parsed as Record<string, unknown>,
							contentType: response.headers.get('content-type'),
						};
					}

					const schemas = ['urn:ietf:params:scim:schemas:core:2.0:User'];

					const provisioned = await request('Users', 'POST', {
						schemas,
						userName: 'scim-target@example.test',
						displayName: 'Original',
					});

					expect(provisioned.status).toBe(201);
					const id = String(provisioned.body.id);

					const [managed] = await run((database) =>
						database.execute<{ user_id: number }>({
							text: 'SELECT user_id FROM auth_scim_profiles WHERE id = $1',
							params: [id],
						}),
					);

					if (!managed) {
						throw new Error('Missing provisioned SCIM account.');
					}

					const databaseId = managed.user_id;

					observedTargetId = databaseId;

					const patch = (Operations: unknown) => ({
						schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
						Operations,
					});

					expect((await request(`Users/${id}`)).status).toBe(200);
					expect((await request(`Users/${id}`, 'GET', undefined, 'fixture-scim-one')).status).toBe(
						404,
					);
					for (const body of [
						patch([{ op: 'replace', path: 'active', value: '0' }]),
						patch([
							{ op: 'replace', path: 'displayName', value: 'Partial' },
							{ op: 'replace', path: 'active', value: '0' },
						]),
						patch([{ op: 'replace', value: { displayName: 'Partial', active: 'invalid' } }]),
						patch([{ op: 'remove', path: 'active' }]),
						patch([{ op: 'replace', path: 'unsupported', value: 'ignored' }]),
						patch([{ op: 'replace', value: { unsupported: 'ignored' } }]),
						patch([{ op: 'replace', path: 'userName', value: { bad: true } }]),
						patch([
							{
								op: 'replace',
								path: 'emails',
								value: [
									{ value: 'valid@example.test', primary: true },
									{ value: 'other@example.test', primary: true },
								],
							},
						]),
						patch([{ op: 'replace', path: 'name', value: { formatted: 123 } }]),
						patch([
							{
								op: 'replace',
								path: 'emails',
								value: [{ value: 'valid@example.test', primary: 'false' }],
							},
						]),
						patch([
							{
								op: 'replace',
								path: 'emails',
								value: [{ value: 'bad email', type: 'work' }],
							},
						]),
						patch([{ op: 'replace', path: 123, value: 'invalid' }]),
						patch([{ path: 'displayName', value: 'missing operation' }]),
						patch([]),
						patch(null),
						patch([null]),
						null,
						[],
						{
							schemas: ['wrong'],
							Operations: [{ op: 'replace', path: 'displayName', value: 'Partial' }],
						},
					]) {
						const rejected = await request(`Users/${id}`, 'PATCH', body);

						expect(rejected.status).toBe(400);
						expect(rejected.contentType).toContain('application/scim+json');
						expect(rejected.body.schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:Error']);
						expect(rejected.body.status).toBe('400');
						const stored = await run(async (database) =>
							database
								.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
								.findOrFail(databaseId),
						);

						expect(stored.get('name')).toBe('Original');
						expect(stored.get('email')).toBe('scim-target@example.test');
						expect(stored.get('password')).toBe('');
					}

					for (const method of ['POST', 'PUT']) {
						const rejected = await request(method === 'POST' ? 'Users' : `Users/${id}`, method, {
							schemas,
							userName: 'inactive@example.test',
							displayName: 'Inactive',
							active: 'invalid',
						});

						expect(rejected.status).toBe(400);
						expect(
							await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
									.where({ email: 'inactive@example.test' })
									.count(),
							),
						).toBe(0);
					}

					failObserver = 'update';
					try {
						for (const method of ['PATCH', 'PUT']) {
							const body =
								method === 'PATCH'
									? patch([{ op: 'replace', path: 'displayName', value: 'Must roll back' }])
									: {
											schemas,
											userName: 'rollback-updated@example.test',
											displayName: 'Must roll back',
										};

							expect((await request(`Users/${id}`, method, body)).status).toBe(503);
							const unchanged = await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
									.findOrFail(databaseId),
							);

							expect(unchanged.get('name')).toBe('Original');
							expect(unchanged.get('email')).toBe('scim-target@example.test');
						}
					} finally {
						failObserver = undefined;
					}
					failObserver = 'create';
					try {
						expect(
							(
								await request('Users', 'POST', {
									schemas,
									userName: 'rollback-created@example.test',
									displayName: 'Must roll back',
								})
							).status,
						).toBe(503);
						expect(
							await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
									.where({ email: 'rollback-created@example.test' })
									.count(),
							),
						).toBe(0);
					} finally {
						failObserver = undefined;
					}
					failObserver = 'update';
					try {
						expect((await request(`Users/${id}`, 'DELETE')).status).toBe(503);
						expect(
							await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
									.findOrFail(databaseId),
							),
						).not.toBeNull();
					} finally {
						failObserver = undefined;
					}
					const changed = await request(
						`Users/${id}`,
						'PATCH',
						patch([
							{ op: 'replace', path: 'displayName', value: 'Changed' },
							{
								op: 'add',
								path: 'emails',
								value: [{ value: 'UPDATED@example.test', primary: true }],
							},
						]),
					);

					expect(changed.status).toBe(200);
					expect(changed.body.userName).toBe('scim-target@example.test');
					expect(changed.body.emails).toEqual([{ value: 'updated@example.test', primary: true }]);
					expect(changed.body.name).toEqual({ formatted: 'Changed' });
					const objectPatch = await request(
						`Users/${id}`,
						'PATCH',
						patch([
							{
								op: 'replace',
								value: {
									name: { givenName: 'New', familyName: 'Name' },
									userName: 'final@example.test',
									active: true,
								},
							},
						]),
					);

					expect(objectPatch.status).toBe(200);
					expect(objectPatch.body.name).toEqual({
						formatted: 'New Name',
						givenName: 'New',
						familyName: 'Name',
					});
					const created = await request('Users', 'POST', {
						schemas,
						userName: 'created@example.test',
						name: { formatted: 'Created' },
						active: true,
					});

					expect(created.status).toBe(201);
					expect(
						(
							await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
									.where({ email: 'created@example.test' })
									.first(),
							)
						)?.get('tenant_id'),
					).toBe(2);
					const replaced = await request(`Users/${id}`, 'PUT', {
						schemas,
						userName: 'replaced@example.test',
						name: { formatted: 'Replaced' },
						displayName: 'Replaced',
						active: true,
					});

					expect(replaced.status).toBe(200);
					expect(replaced.body.name).toEqual({ formatted: 'Replaced' });
					const untouched = await run(async (database) =>
						database
							.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
							.findOrFail(neighbor.get('id')),
					);

					expect(untouched.get('name')).toBe('Neighbor');
					expect(untouched.get('password')).toBe(password);
					expect((await request(`Users/${id}`, 'DELETE')).status).toBe(204);
					expect((await request(`Users/${id}`)).status).toBe(404);
				} finally {
					await command?.context.dispose();
					await boot.context.dispose();
				}
				process.chdir(repoRoot);
			}
		},
	);

	appTest(
		'generated JSON and HTML email verification keeps links retryable across failures and applies once',
		async () => {
			const root = await tempDir();

			const app = generateFromArgs(root, [
				'verify-runtime',
				'--frontend=react',
				'--auth=cookie-token',
				'--email-verification',
				'--yes',
			]);

			const packagePath = join(app, 'package.json');

			const pkg = JSON.parse(await readFile(packagePath, 'utf8'));

			for (const name of ['core', 'bootstrap', 'cli']) {
				pkg.dependencies[`@getstrata/${name}`] =
					`file:${join(repoRoot, `packages/strata-${name}`)}`;
			}

			await writeFile(packagePath, JSON.stringify(pkg));
			installGeneratedAppDependencies(app);
			process.chdir(app);
			const databaseUrl = await isolatedDatabaseUrl();

			Object.assign(process.env, {
				...isolatedRuntimeEnvironment(databaseUrl),
				APP_ENV: 'local',
				FRONTEND_MODE: 'react',
				TENANCY_DRIVER: 'none',
				AUTH_DEV_HEADERS: 'false',
				LOGIN_RATE_LIMIT_PER_WINDOW: '6',
				APP_KEY_PREFIX: `verification-${crypto.randomUUID()}`,
				SESSION_SECRET: 'dev-verification-secret-at-least-32-characters',
				MAIL_DRIVER: 'log',
				CACHE_DRIVER: 'array',
				QUEUE_DRIVER: 'sync',
			});
			await prepareObserverFixture(app);
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { User, fixtureObserverService } = await import(join(app, 'src/models/User.ts'));

			const { AuthOneTimeToken } = await import(join(app, 'src/models/AuthOneTimeToken.ts'));

			const { hashOneTimeToken, generateOneTimeToken, AUTH_ONE_TIME_PURPOSES } =
				await import('@getstrata/core/auth/oneTimeToken');

			const { absoluteTemporarySignedUrl } = await import('@getstrata/core/http/signedUrl');

			const { hashPassword } = await import('@getstrata/core/auth/password');

			let observerFailureId: number | undefined;

			const verifiedEvents: Array<Record<string, unknown> | undefined> = [];

			const boot = await bootstrapOnFreePort(bootstrapApp, {
				authEventLogger: {
					info: (_message: string, context?: Record<string, unknown>) => {
						verifiedEvents.push(context);
					},
					warn: () => {},
				},
				migrate: true,
				services: [
					fixtureObserverService({
						updated(model: { get(key: string): unknown }) {
							if (Number(model.get('id')) === observerFailureId) {
								throw new Error('injected verification observer failure');
							}
						},
					}),
				],
				mode: 'http',
				server: { native: { hostname: '127.0.0.1' } },
			});

			const run = fixtureRun(boot);

			const owner = new SQL(postgresUrlOptions(databaseUrl));

			const server = requiredServer(boot.server),
				origin = `http://127.0.0.1:${server.port}`;

			process.env.APP_URL = origin;

			try {
				await owner.unsafe(
					'CREATE TABLE verification_effect_count(user_id INTEGER PRIMARY KEY, writes INTEGER NOT NULL)',
				);
				const role = decodeURIComponent(
					new URL(isolatedRuntimeEnvironment(databaseUrl).DATABASE_URL).username,
				);

				await owner.unsafe(
					`GRANT SELECT, INSERT, UPDATE ON verification_effect_count TO ${quoteSqlIdentifier(role)}`,
				);
				await owner.unsafe(
					'CREATE FUNCTION count_verification() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO verification_effect_count VALUES (NEW.id, 1) ON CONFLICT (user_id) DO UPDATE SET writes = verification_effect_count.writes + 1; RETURN NEW; END $$',
				);
				await owner.unsafe(
					'CREATE TRIGGER count_verification AFTER UPDATE OF email_verified_at ON users FOR EACH ROW EXECUTE FUNCTION count_verification()',
				);
				await owner.unsafe(REJECT_WRITE_FUNCTION);
				const password = await hashPassword('Initial!Password123');

				const neighbor = await run(async (database) =>
					database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).create(
						{ name: 'Neighbor' },
						{
							email: 'verification-neighbor@example.test',
							email_lookup: 'verification-neighbor@example.test',
							password,
							is_admin: false,
						},
					),
				);

				const csrf = await jsonCsrfHeaders(origin);

				for (const html of [false, true]) {
					const path = html ? '/email/verify' : '/api/v1/auth/verify-email';

					const user = await run(async (database) =>
						database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).create(
							{ name: 'Verification fixture' },
							{
								email: `verify-${html}@example.test`,
								email_lookup: `verify-${html}@example.test`,
								password,
								is_admin: false,
							},
						),
					);

					const id = Number(user.get('id'));

					const issue = async (purpose: string, expires = Date.now() + 60000) => {
						const issued = generateOneTimeToken(resolveTokenPepper(process.env));

						const row = await run(async (database) =>
							database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(AuthOneTimeToken).create({
								purpose,
								user_id: id,
								token_hash: issued.hash,
								expires_at: new Date(expires).toISOString(),
							}),
						);

						const link = absoluteTemporarySignedUrl(
							path,
							60,
							{
								token: issued.plain,
								id: String(id),
								address: hashOneTimeToken(
									String(user.get('email')),
									resolveTokenPepper(process.env),
								),
							},
							process.env.APP_URL ?? 'http://localhost:3000',
							requireConfiguredSecret(
								['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
								'signed-url-secret',
								process.env,
							),
						);

						return { row, link };
					};

					const submit = (link: string, withCsrf = true) =>
						fetch(link, {
							method: html ? 'GET' : 'POST',
							redirect: 'manual',
							headers: withCsrf ? csrf.headers : { origin, 'content-type': 'application/json' },
							body: html ? undefined : '{}',
						});

					const consumed = async (row: { get(key: string): unknown }) =>
						(
							await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(AuthOneTimeToken)
									.findOrFail(Number(row.get('id'))),
							)
						).get('consumed_at');

					const valid = await issue(AUTH_ONE_TIME_PURPOSES.emailVerify);

					expect((await submit(`${valid.link}&tampered=true`)).status).toBe(403);
					expect(await consumed(valid.row)).toBeNull();

					if (!html) {
						expect((await submit(valid.link, false)).status).toBe(403);
						expect(await consumed(valid.row)).toBeNull();
					}

					const wrong = await issue(AUTH_ONE_TIME_PURPOSES.passwordReset);

					expect((await submit(wrong.link)).status).toBe(html ? 302 : 403);
					expect(await consumed(wrong.row)).toBeNull();
					const expired = await issue(AUTH_ONE_TIME_PURPOSES.emailVerify, Date.now() - 1000);

					expect((await submit(expired.link)).status).toBe(html ? 302 : 403);
					expect(await consumed(expired.row)).toBeNull();
					expect(
						(
							await run(async (database) =>
								database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
							)
						).get('email_verified_at'),
					).toBeNull();
					await owner.unsafe(
						`CREATE TRIGGER reject_verification BEFORE UPDATE ON users FOR EACH ROW WHEN (OLD.id = ${id}) EXECUTE FUNCTION reject_write()`,
					);
					try {
						expect((await submit(valid.link)).status).toBe(400);
					} finally {
						await owner.unsafe('DROP TRIGGER reject_verification ON users');
					}
					expect(await consumed(valid.row)).toBeNull();
					expect(
						(
							await run(async (database) =>
								database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
							)
						).get('email_verified_at'),
					).toBeNull();
					const previousEvents = verifiedEvents.length;

					observerFailureId = id;
					try {
						expect((await submit(valid.link)).status).toBe(500);
						expect(verifiedEvents).toHaveLength(previousEvents);
					} finally {
						observerFailureId = undefined;
					}
					expect(await consumed(valid.row)).toBeNull();
					expect(
						(
							await run(async (database) =>
								database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
							)
						).get('email_verified_at'),
					).toBeNull();
					expect(
						await executeFixture(
							run,
							'SELECT * FROM verification_effect_count WHERE user_id = $1',
							[id],
						),
					).toHaveLength(0);
					const success = await submit(valid.link);

					expect(success.status).toBe(html ? 302 : 200);
					expect(verifiedEvents.slice(previousEvents)).toEqual([
						{
							event: 'auth.email-verification',
							outcome: 'success',
							mechanism: 'signed-link',
						},
					]);
					expect(await consumed(valid.row)).not.toBeNull();
					const verified = (
						await run(async (database) =>
							database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
						)
					).get('email_verified_at');

					expect(verified).not.toBeNull();
					expect((await submit(valid.link)).status).toBe(html ? 302 : 403);
					expect(
						(
							await run(async (database) =>
								database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
							)
						).get('email_verified_at'),
					).toEqual(verified);
					expect(
						await executeFixture(
							run,
							'SELECT writes FROM verification_effect_count WHERE user_id = $1',
							[id],
						),
					).toEqual([{ writes: 1 }]);
					const next = await run(async (database) =>
						database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).create(
							{ name: 'Concurrent verification' },
							{
								email: `concurrent-${html}@example.test`,
								email_lookup: `concurrent-${html}@example.test`,
								password,
								is_admin: false,
							},
						),
					);

					const nextId = Number(next.get('id'));

					const issued = generateOneTimeToken(resolveTokenPepper(process.env));

					await run(async (database) =>
						database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(AuthOneTimeToken).create({
							purpose: AUTH_ONE_TIME_PURPOSES.emailVerify,
							user_id: nextId,
							token_hash: issued.hash,
							expires_at: new Date(Date.now() + 60000).toISOString(),
						}),
					);
					const link = absoluteTemporarySignedUrl(
						path,
						60,
						{
							token: issued.plain,
							id: String(nextId),
							address: hashOneTimeToken(String(next.get('email')), resolveTokenPepper(process.env)),
						},
						process.env.APP_URL ?? 'http://localhost:3000',
						requireConfiguredSecret(
							['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
							'signed-url-secret',
							process.env,
						),
					);

					const attempts = await Promise.all([submit(link), submit(link)]);

					expect(attempts.map((r) => r.status).sort()).toEqual(html ? [302, 302] : [200, 403]);
					expect(
						(
							await run(async (database) =>
								database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(nextId),
							)
						).get('email_verified_at'),
					).not.toBeNull();
					expect(
						await executeFixture(
							run,
							'SELECT writes FROM verification_effect_count WHERE user_id = $1',
							[nextId],
						),
					).toEqual([{ writes: 1 }]);
					expect(
						(
							await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User)
									.findOrFail(neighbor.get('id')),
							)
						).get('email_verified_at'),
					).toBeNull();
					expect(
						(
							await run(async (database) =>
								database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
							)
						).get('password'),
					).toBe(password);
				}

				const forgot = () =>
					fetch(`${origin}/forgot-password`, {
						method: 'POST',
						redirect: 'manual',
						headers: { ...csrf.headers, 'content-type': 'application/x-www-form-urlencoded' },
						body: new URLSearchParams({ _token: csrf.token, email: 'missing@example.test' }),
					}).then((response) => response.status);

				expect(await forgot()).toBe(302);
				const email = 'verification-neighbor@example.test';

				const login = await fetch(`${origin}/api/v1/auth/login`, {
					method: 'POST',
					headers: csrf.headers,
					body: JSON.stringify({ email, password: 'Initial!Password123' }),
				});

				expect(login.status).toBe(200);
				const signed = await jsonCsrfHeaders(origin, mergeCookies(login, csrf.cookie));

				const resend = (html: boolean) =>
					fetch(
						origin +
							(html
								? '/email/verification-notification'
								: '/api/v1/auth/verification-notification'),
						{
							method: 'POST',
							redirect: 'manual',
							headers: {
								...signed.headers,
								'content-type': html ? 'application/x-www-form-urlencoded' : 'application/json',
							},
							body: html ? new URLSearchParams({ _token: signed.token }) : '{}',
						},
					).then((response) => response.status);

				const proofs = () =>
					executeFixture(
						run,
						"SELECT id FROM auth_one_time_tokens WHERE user_id=$1 AND purpose='email_verify'",
						[neighbor.get('id')],
					);

				expect(await Promise.all([resend(true), resend(false)])).toEqual([302, 200]);
				expect(await proofs()).toHaveLength(1);
				await executeFixture(run, 'UPDATE users SET email_verified_at=now() WHERE id=$1', [
					neighbor.get('id'),
				]);
				await executeFixture(run, 'DELETE FROM auth_one_time_tokens WHERE user_id=$1', [
					neighbor.get('id'),
				]);
				expect(await resend(true)).toBe(302);
				expect(await resend(false)).toBe(200);
				expect(await proofs()).toHaveLength(0);
				expect(await resend(true)).toBe(302);
				expect(await resend(false)).toBe(200);
				expect(await resend(true)).toBe(429);
				expect(await resend(false)).toBe(429);

				for (let attempt = 0; attempt < 5; attempt++) {
					expect(await forgot()).toBe(302);
				}

				expect(await forgot()).toBe(429);
			} finally {
				observerFailureId = undefined;
				await owner.close();
				await boot.context.dispose();
			}
		},
	);

	appTest(
		'generated JSON and HTML password resets validate before atomic consumption and revocation',
		async () => {
			const root = await tempDir();

			const app = generateFromArgs(root, [
				'reset-runtime',
				'--frontend=react',
				'--auth=cookie-token',
				'--yes',
			]);

			const packagePath = join(app, 'package.json');

			const pkg = JSON.parse(await readFile(packagePath, 'utf8'));

			for (const name of ['core', 'bootstrap', 'cli']) {
				pkg.dependencies[`@getstrata/${name}`] =
					`file:${join(repoRoot, `packages/strata-${name}`)}`;
			}

			await writeFile(packagePath, JSON.stringify(pkg));
			installGeneratedAppDependencies(app);
			process.chdir(app);
			const databaseUrl = await isolatedDatabaseUrl();

			Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
			process.env.APP_ENV = 'local';
			process.env.FRONTEND_MODE = 'react';
			process.env.TENANCY_DRIVER = 'none';
			process.env.SESSION_SECRET = 'dev-session-secret-change-me-please-32ch';
			process.env.AUTH_DEV_HEADERS = 'false';
			process.env.MAIL_DRIVER = 'log';
			process.env.CACHE_DRIVER = 'array';
			process.env.QUEUE_DRIVER = 'sync';
			const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

			const { User } = await import(join(app, 'src/models/User.ts'));

			const { AuthOneTimeToken } = await import(join(app, 'src/models/AuthOneTimeToken.ts'));

			const { generateOneTimeToken, AUTH_ONE_TIME_PURPOSES } =
				await import('@getstrata/core/auth/oneTimeToken');

			const { absoluteTemporarySignedUrl } = await import('@getstrata/core/http/signedUrl');

			const { hashPassword, verifyPassword } = await import('@getstrata/core/auth/password');

			process.env.LOGIN_RATE_LIMIT_PER_WINDOW = '12';
			process.env.APP_KEY_PREFIX = `reset-runtime-${crypto.randomUUID()}`;
			let failedRecovery = Promise.withResolvers<string>();

			const boot = await bootstrapOnFreePort(bootstrapApp, {
				logging: {
					sink: {
						write(line: string) {
							if (line.includes('Password reset work unavailable')) {
								failedRecovery.resolve(line);
							}
						},
					},
				},
				migrate: true,
				mode: 'http',
				server: { native: { hostname: '127.0.0.1' } },
			});

			const run = fixtureRun(boot);

			const owner = new SQL(postgresUrlOptions(databaseUrl));

			const server = requiredServer(boot.server);

			const origin = `http://127.0.0.1:${server.port}`;

			process.env.APP_URL = origin;
			try {
				const { STARTER_AUTH_SERVICES } = await import(join(app, 'src/bootstrap/auth.ts'));

				const authServices = boot.context.container.resolve(STARTER_AUTH_SERVICES);

				for (const html of [false, true]) {
					const password = 'Initial!Password123';

					const replacement = 'Replacement!Password123';

					const user = await run(async (database) =>
						database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).create(
							{ name: 'Reset fixture' },
							{
								email: `reset-${html}@example.test`,
								email_lookup: `reset-${html}@example.test`,
								password: await hashPassword(password),
								is_admin: false,
							},
						),
					);

					const id = Number(user.get('id'));

					const csrf = await jsonCsrfHeaders(origin);

					let cookie = csrf.cookie;

					function currentCsrfToken(): string {
						const token = csrfCookieValue(cookie);

						if (!token) {
							throw new Error('Expected the current browser CSRF cookie.');
						}

						return token;
					}

					async function post(
						path: string,
						body: object | URLSearchParams | string,
						raw = false,
						signal?: AbortSignal,
					) {
						const response = await fetch(new URL(path, origin), {
							method: 'POST',
							redirect: 'manual',
							signal,
							headers: {
								...csrf.headers,
								cookie,
								'x-csrf-token': currentCsrfToken(),
								'content-type':
									body instanceof URLSearchParams
										? 'application/x-www-form-urlencoded'
										: 'application/json',
							},
							body: raw
								? String(body)
								: body instanceof URLSearchParams
									? body
									: JSON.stringify(body),
						});

						cookie = mergeCookies(response, cookie);

						return response;
					}

					// Check the stored credentials independently of the response shape.
					const credentialCounts = () =>
						executeFixture(
							run,
							'SELECT (SELECT COUNT(*)::int FROM sessions WHERE user_id = $1) AS sessions, (SELECT COUNT(*)::int FROM api_tokens WHERE user_id = $1) AS tokens',
							[id],
						);

					const credentials = { email: user.get('email'), password };

					for (let attempt = 0; attempt < 13; attempt++) {
						const signed = await post('/api/v1/auth/login', credentials);

						expect(signed.status).toBe(200);
					}

					const session = await post('/api/v1/auth/login', credentials);

					expect(session.status).toBe(200);
					expect(await session.json()).toEqual({ ok: true });
					expect(await credentialCounts()).toEqual([{ sessions: 1, tokens: 0 }]);
					const login = await post('/api/v1/auth/tokens', credentials);

					expect(login.status).toBe(200);
					expect(await credentialCounts()).toEqual([{ sessions: 1, tokens: 1 }]);
					const loginBody: unknown = await login.json();

					if (
						typeof loginBody !== 'object' ||
						loginBody === null ||
						!('token' in loginBody) ||
						typeof loginBody.token !== 'string'
					) {
						throw new Error('Login token missing.');
					}

					const token = loginBody.token;

					const credentialStatus = (bearer?: string) =>
						fetch(`${origin}/api/user`, {
							headers: bearer ? { authorization: `Bearer ${bearer}` } : { cookie },
							redirect: 'manual',
						}).then((response) => response.status);

					for (const bearer of [undefined, token]) {
						expect(await credentialStatus(bearer)).toBe(200);
					}

					const entered = Promise.withResolvers<string>();

					const release = Promise.withResolvers<void>();

					const delivered = Promise.withResolvers<void>();

					const mail = spyOn(authServices.mail, 'send').mockImplementation(
						async (message: { to: string }) => {
							entered.resolve(message.to);
							await release.promise;
							delivered.resolve();
						},
					);

					const forgot = (email: string) =>
						post(
							html ? '/forgot-password' : '/api/v1/auth/forgot-password',
							html ? new URLSearchParams({ _token: currentCsrfToken(), email }) : { email },
							false,
							AbortSignal.timeout(2000),
						);

					try {
						const known = forgot(String(credentials.email));

						expect(await entered.promise).toBe(credentials.email);
						const accepted = await known;

						const unknown = await forgot(`unknown-reset-${html}@example.test`);

						expect(accepted.status).toBe(html ? 302 : 200);
						expect(unknown.status).toBe(accepted.status);
						expect(await unknown.text()).toBe(await accepted.text());
						expect(mail).toHaveBeenCalledTimes(1);
					} finally {
						release.resolve();
						await delivered.promise;
						mail.mockRestore();
					}

					await executeFixture(
						run,
						"DELETE FROM auth_one_time_tokens WHERE user_id = $1 AND purpose = 'password_reset'",
						[id],
					);
					await owner.unsafe(REJECT_WRITE_FUNCTION);
					await owner.unsafe(
						'CREATE TRIGGER reject_reset_request BEFORE INSERT ON auth_one_time_tokens FOR EACH ROW EXECUTE FUNCTION reject_write()',
					);
					failedRecovery = Promise.withResolvers<string>();
					try {
						const failed = await forgot(String(credentials.email));

						expect(failed.status).toBe(html ? 302 : 200);
						expect(await failedRecovery.promise).not.toContain(String(credentials.email));
					} finally {
						await owner.unsafe('DROP TRIGGER reject_reset_request ON auth_one_time_tokens');
					}

					const issued = generateOneTimeToken(resolveTokenPepper(process.env));

					await run(async (database) =>
						database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(AuthOneTimeToken).create({
							purpose: AUTH_ONE_TIME_PURPOSES.passwordReset,
							user_id: id,
							token_hash: issued.hash,
							expires_at: new Date(Date.now() + 60000).toISOString(),
						}),
					);
					const link = absoluteTemporarySignedUrl(
						html ? '/reset-password' : '/api/v1/auth/reset-password',
						60,
						{ token: issued.plain, email: String(user.get('email')) },
						process.env.APP_URL ?? 'http://localhost:3000',
						requireConfiguredSecret(
							['SIGNED_URL_SECRET', 'SESSION_SECRET', 'OAUTH_STATE_SECRET'],
							'signed-url-secret',
							process.env,
						),
					);

					const consumed = async () =>
						(
							await run(async (database) =>
								database
									.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(AuthOneTimeToken)
									.query()
									.where({ token_hash: issued.hash })
									.first(),
							)
						)?.get('consumed_at');

					const submit = (value: string) =>
						post(
							link,
							html
								? new URLSearchParams({
										password: value,
										email: String(user.get('email')),
										_token: currentCsrfToken(),
									})
								: { password: value },
						);

					const short = await submit('short');

					expect(short.status, await short.text()).toBe(422);
					expect(await consumed()).toBeNull();

					if (!html) {
						for (const value of [null, 123456789, {}, []]) {
							expect((await post(link, { password: value })).status).toBe(422);
							expect(await consumed()).toBeNull();
						}

						expect((await post(link, '{', true)).status).toBeGreaterThanOrEqual(400);
						expect(await consumed()).toBeNull();
					}

					await owner.unsafe(REJECT_WRITE_FUNCTION);

					for (const table of ['users', 'api_tokens']) {
						const operation = table === 'users' ? 'UPDATE' : 'DELETE';

						await owner.unsafe(
							`CREATE TRIGGER reject_reset BEFORE ${operation} ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_write()`,
						);
						try {
							expect((await submit(replacement)).status).toBe(400);
						} finally {
							await owner.unsafe(`DROP TRIGGER reject_reset ON ${table}`);
						}
						expect(await consumed()).toBeNull();
						expect(
							await verifyPassword(
								password,
								(
									await run(async (database) =>
										database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
									)
								).get('password'),
							),
						).toBe(true);
						for (const bearer of [undefined, token]) {
							expect(await credentialStatus(bearer)).toBe(200);
						}
					}

					expect((await submit(replacement)).status).toBe(html ? 302 : 200);
					expect(await consumed()).not.toBeNull();
					expect(
						await verifyPassword(
							replacement,
							(
								await run(async (database) =>
									database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
								)
							).get('password'),
						),
					).toBe(true);
					for (const bearer of [undefined, token]) {
						expect(await credentialStatus(bearer)).toBe(401);
					}

					// JSON rejects the stale session first. The browser clears it and checks the link.
					expect((await submit('Another!Password123')).status).toBe(html ? 403 : 401);
					cookie = csrf.cookie;
					expect((await submit('Another!Password123')).status).toBe(403);
					expect(
						await verifyPassword(
							replacement,
							(
								await run(async (database) =>
									database.model<FixtureRow, 'id', Model<FixtureRow, 'id'>>(User).findOrFail(id),
								)
							).get('password'),
						),
					).toBe(true);
				}
			} finally {
				await owner.close();
				await boot.context.dispose();
			}
		},
	);

	appTest('cookie HTML app serves welcome, login, register, and signs in', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'cookie-app',
			'--oidc',
			'--frontend=react',
			'--auth=cookie',
			'--yes',
		]);

		const repo = repoRoot;

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
		};

		pkg.dependencies['@getstrata/core'] = `file:${join(repo, 'packages/strata-core')}`;
		pkg.dependencies['@getstrata/bootstrap'] = `file:${join(repo, 'packages/strata-bootstrap')}`;
		pkg.dependencies['@getstrata/cli'] = `file:${join(repo, 'packages/strata-cli')}`;
		await Bun.write(join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
		await installPackedGeneratedApp(app);

		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'react';
		process.env.TENANCY_DRIVER = 'none';
		process.env.SESSION_SECRET = 'dev-session-secret-change-me-please-32ch';
		process.env.FEATURE_REGISTRATION = 'true';
		process.env.AUTH_DEV_HEADERS = 'false';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';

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
			const { bootstrapApp } = await import(`${join(app, 'src/bootstrap/createApp.ts')}`);

			const boot = await bootstrapOnFreePort(bootstrapApp, {
				migrate: true,
				mode: 'http',
				server: { native: { hostname: '127.0.0.1' } },
			});

			const run = fixtureRun(boot);

			const { seed } = await import(join(app, 'src/db/seed.ts'));

			expect(await executeFixture(run, 'SELECT COUNT(*)::int AS count FROM users')).toEqual([
				{ count: 0 },
			]);
			const previousAppEnv = process.env.APP_ENV;

			try {
				for (const appEnv of ['production', 'staging']) {
					process.env.APP_ENV = appEnv;
					await expect(seed()).rejects.toThrow(
						'Demo seeding is disabled in production and staging.',
					);
				}
			} finally {
				if (previousAppEnv === undefined) {
					delete process.env.APP_ENV;
				} else {
					process.env.APP_ENV = previousAppEnv;
				}
			}
			expect(await executeFixture(run, 'SELECT COUNT(*)::int AS count FROM users')).toEqual([
				{ count: 0 },
			]);
			await (await import(join(app, 'src/db/seed.ts'))).seed();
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
				expect(homeHtml).not.toContain('hx-target=');
				const representations: Record<string, string>[] = [
					{ 'HX-Request': 'true' },
					{ 'HX-Request': 'true', 'HX-Boosted': 'true' },
					{ 'HX-Request': 'true', 'HX-History-Restore-Request': 'true' },
				];

				for (const headers of representations) {
					const response = await fetch(`${origin}/`, { headers });

					const html = await response.text();

					expect(response.status).toBe(200);
					expect(html.replaceAll('<!-- -->', '')).toContain('Welcome to cookie-app');
					expect(html).toContain('<div id="page-content">');
					expect(html).toContain('<html');
					expect(html).not.toContain('hx-target=');
					expect(response.headers.get('vary')?.toLowerCase() ?? '').not.toContain('hx-');
				}

				const requestedLogin = await fetch(`${origin}/login`, {
					headers: { 'HX-Request': 'true' },
				});

				expect(await requestedLogin.text()).toContain('<div id="page-content">');
				expect(login.status).toBe(200);
				expect(loginHtml).toContain('Sign in');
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
				// A flag is exactly true or false: `1` used to switch OAuth off silently.
				process.env.FEATURE_OAUTH = '1';
				await expect(
					bootstrapOnFreePort(bootstrapApp, {
						mode: 'http',
						server: { native: { hostname: '127.0.0.1' } },
					}),
				).rejects.toThrow('FEATURE_OAUTH="1": expected true or false');

				for (const flag of ['true', 'false']) {
					process.env.FEATURE_OAUTH = flag;
					const featureBoot = await bootstrapOnFreePort(bootstrapApp, {
						mode: 'http',
						server: { native: { hostname: '127.0.0.1' } },
					});

					try {
						const page = await fetch(
							`http://127.0.0.1:${requiredServer(featureBoot.server).port}/login`,
						);

						expect((await page.text()).includes('href="/auth/oidc"')).toBe(flag === 'true');
					} finally {
						await featureBoot.context.dispose();
					}
				}

				process.env.FEATURE_OAUTH = 'false';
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
					headers: { cookie: cookies, origin, 'HX-Request': 'true' },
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
				const { STARTER_AUTH_SERVICES } = await import(join(app, 'src/bootstrap/auth.ts'));

				const resolvedUser = await boot.invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'generated-cookie-reader-test' } },
					(ports: ExecutionPersistence) =>
						boot.context.container
							.resolve(STARTER_AUTH_SERVICES)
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
			} finally {
				await boot.context.dispose();
			}
		} finally {
			process.chdir(repoRoot);
		}
	});

	appTest('token API app mints expiring tokens and rejects expired ones', async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'token-app',
			'--frontend=api',
			'--mfa',
			'--email-verification',
			'--yes',
		]);

		const repo = repoRoot;

		const pkg = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as {
			dependencies: Record<string, string>;
		};

		pkg.dependencies['@getstrata/core'] = `file:${join(repo, 'packages/strata-core')}`;
		pkg.dependencies['@getstrata/bootstrap'] = `file:${join(repo, 'packages/strata-bootstrap')}`;
		pkg.dependencies['@getstrata/cli'] = `file:${join(repo, 'packages/strata-cli')}`;
		await Bun.write(join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
		installGeneratedAppDependencies(app);

		process.chdir(app);
		const databaseUrl = await isolatedDatabaseUrl();

		Object.assign(process.env, isolatedRuntimeEnvironment(databaseUrl));
		process.env.APP_KEY_PREFIX = `token-expiry-${crypto.randomUUID()}`;
		process.env.APP_ENV = 'local';
		process.env.FRONTEND_MODE = 'api';
		process.env.TENANCY_DRIVER = 'none';
		process.env.AUTH_DEV_HEADERS = 'false';
		process.env.FEATURE_API_TOKENS = 'true';
		delete process.env.SESSION_SECRET;
		process.env.SIGNED_URL_SECRET = crypto.randomUUID();
		process.env.CSRF_SECRET = crypto.randomUUID();
		process.env.KMS_ENCRYPTION_KEYRING = encryptionKeyring('a'.repeat(64));
		process.env.FEATURE_MFA = 'true';
		process.env.FEATURE_EMAIL_VERIFICATION = 'true';
		process.env.TOKEN_HASH_PEPPER = 'dev-token-pepper-change-me';
		process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS = '30';
		process.env.MAIL_DRIVER = 'log';
		process.env.CACHE_DRIVER = 'array';
		process.env.QUEUE_DRIVER = 'sync';

		try {
			const { bootstrapApp } = await import(`${join(app, 'src/bootstrap/createApp.ts')}`);

			const authEvents: Array<Record<string, unknown> | undefined> = [];

			const captureEvent = (_message: string, context?: Record<string, unknown>) => {
				authEvents.push(context);
			};

			const boot = await bootstrapOnFreePort(bootstrapApp, {
				authEventLogger: { info: captureEvent, warn: captureEvent },
				migrate: true,
				mode: 'http',
				server: { native: { hostname: '127.0.0.1' } },
			});

			const run = fixtureRun(boot);

			await (await import(join(app, 'src/db/seed.ts'))).seed();
			const server = requiredServer(boot.server);

			const origin = `http://127.0.0.1:${server.port}`;

			try {
				// Stateless JSON clients can authenticate directly, without a browser session or CSRF cookie.
				const headersJson = { 'content-type': 'application/json' };

				const wrongPassword = await fetch(`${origin}/api/v1/auth/login`, {
					method: 'POST',
					headers: headersJson,
					body: JSON.stringify({ email: 'demo@example.com', password: 'wrong-password-fixture' }),
				});

				expect(wrongPassword.status).toBe(422);
				expect(authEvents).toEqual([
					{ event: 'auth.login', outcome: 'denied', mechanism: 'password' },
				]);

				const login = await fetch(`${origin}/api/v1/auth/login`, {
					method: 'POST',
					headers: headersJson,
					body: JSON.stringify({
						email: 'demo@example.com',
						password: 'StrataDemo!ChangeMe',
						token_name: 'Inventory sync',
						abilities: [],
					}),
				});

				expect(login.status).toBe(200);
				expect(login.headers.getSetCookie()).toEqual([]);
				const minted = (await login.json()) as { token: string; expires_at: string | null };

				expect(minted.token.startsWith('strp_')).toBe(true);
				expect(minted.expires_at).toBeTruthy();
				const expiresAt = new Date(minted.expires_at ?? '');

				const days = (expiresAt.getTime() - Date.now()) / 86_400_000;

				expect(days).toBeGreaterThan(29);
				expect(days).toBeLessThanOrEqual(30);

				const stored = (await executeFixture(
					run,
					'SELECT name, abilities, last_used_at, expires_at FROM api_tokens ORDER BY id DESC LIMIT 1',
				)) as Array<{ expires_at: string | null }>;

				expect(stored[0]?.expires_at).toBeTruthy();
				expect(stored[0]).toMatchObject({
					name: 'Inventory sync',
					abilities: '[]',
					last_used_at: null,
				});

				const me = await fetch(`${origin}/api/v1/auth/me`, {
					headers: { authorization: `Bearer ${minted.token}` },
				});

				expect(me.status).toBe(200);
				expect(authEvents).toEqual([
					{ event: 'auth.login', outcome: 'denied', mechanism: 'password' },
					{ event: 'auth.login', outcome: 'success', mechanism: 'password' },
				]);

				expect(
					await executeFixture(run, 'SELECT last_used_at IS NOT NULL AS used FROM api_tokens'),
				).toEqual([{ used: true }]);

				const manage = (password: string) =>
					fetch(`${origin}/api/v1/auth/credentials`, {
						method: 'POST',
						headers: { ...headersJson, authorization: `Bearer ${minted.token}` },
						body: JSON.stringify({ password }),
					});

				expect((await manage('wrong')).status).toBe(403);
				const inventory = await manage('StrataDemo!ChangeMe');

				expect(inventory.status).toBe(200);
				const details = await inventory.text();

				expect(details).toContain('Inventory sync');
				expect(details).not.toContain(minted.token);
				expect(details).not.toContain('token_hash');
				expect(details).not.toContain('devices');

				// Backdate the stored expiry: the same token must now be unauthorized.
				await executeFixture(
					run,
					'UPDATE api_tokens SET expires_at = $1 WHERE id = (SELECT MAX(id) FROM api_tokens)',
					[new Date(Date.now() - 60_000).toISOString()],
				);
				const expired = await fetch(`${origin}/api/v1/auth/me`, {
					headers: { authorization: `Bearer ${minted.token}` },
				});

				expect(expired.status).toBe(401);

				const password = 'StrataDemo!ChangeMe';

				const loginWith = (mfa_code?: string) =>
					fetch(`${origin}/api/v1/auth/login`, {
						method: 'POST',
						headers: headersJson,
						body: JSON.stringify({ email: 'demo@example.com', password, mfa_code }),
					});

				const fresh = (await (await loginWith()).json()) as { token: string };

				const headers = { ...headersJson, authorization: `Bearer ${fresh.token}` };

				const url = `${origin}/api/v1/auth/mfa`;

				// The setup secret is handed out only after the password is confirmed.
				expect((await fetch(url, { headers })).status).toBe(423);
				const confirmation = await fetch(`${origin}/api/v1/auth/confirm-password`, {
					method: 'POST',
					headers,
					body: JSON.stringify({ password }),
				});

				expect(confirmation.status).toBe(200);
				const proven = {
					...headers,
					'x-password-confirmation': ((await confirmation.json()) as { confirmation: string })
						.confirmation,
				};

				const setup = await fetch(url, { headers: proven });

				expect(setup.status).toBe(200);
				const { secret, setupToken } = (await setup.json()) as {
					secret: string;
					setupToken: string;
				};

				const enroll = (requestHeaders: Record<string, string>) =>
					fetch(url, {
						method: 'POST',
						headers: requestHeaders,
						body: JSON.stringify({ setupToken, code: generateTotp(secret) }),
					});

				expect((await enroll(headers)).status).toBe(423);
				const enrolled = await enroll(proven);

				expect(enrolled.status).toBe(200);
				const { recoveryCodes } = (await enrolled.json()) as { recoveryCodes: string[] };

				expect(recoveryCodes.length).toBeGreaterThan(0);
				expect((await fetch(url, { headers })).status).toBe(401);
				expect((await loginWith()).status).toBe(401);
				expect((await loginWith(recoveryCodes[0])).status).toBe(200);
				expect((await loginWith(recoveryCodes[0])).status).toBe(422);
			} finally {
				await boot.context.dispose();
			}
		} finally {
			delete process.env.FEATURE_API_TOKENS;
			delete process.env.TOKEN_HASH_PEPPER;
			delete process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS;
			process.chdir(repoRoot);
		}
	});
});

test('removed frontend options cannot erase an existing forced target', async () => {
	const root = await tempDir();

	const target = join(root, 'protected-app');

	await mkdir(target);
	await writeFile(join(target, 'keep.txt'), 'preserved');
	expect(() =>
		generateProject({
			projectName: 'protected-app',
			targetDir: target,
			force: true,
			layers: { ...defaultLayers(), frontend: 'spa-react' as never },
			templateRoot: resolveTemplateRoot(),
		}),
	).toThrow('Invalid starter frontend.');
	expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('preserved');
	expect(() =>
		layersFromFlags(parseCreateStrataArgs(['app', '--spa-prefix=/api', '--yes'])),
	).toThrow('Unknown option --spa-prefix=/api');
});

appTest(
	'generated application policy registry authorizes installed routes without a module policy map',
	async () => {
		const root = await tempDir();

		const app = generateFromArgs(root, [
			'policy-registry',
			'--frontend=api',
			'--auth=token',
			'--yes',
		]);

		const registry = join(app, 'src/policies/register.ts');

		expect(await readFile(registry, 'utf8')).toContain('definePolicies({})');
		expect(await readFile(join(app, 'src/bootstrap/createApp.ts'), 'utf8')).toContain(
			'import { policies } from "../policies/register.ts"',
		);
		await writeFile(
			registry,
			`import {definePolicies,Policy} from "@getstrata/core/auth/policy";
class InventoryPolicy extends Policy {override viewAny(){return true;}}
export const policies=definePolicies({inventory:new InventoryPolicy()});
`,
		);
		const moduleDirectory = join(app, 'src/modules/policy-fixture');

		await mkdir(moduleDirectory, { recursive: true });
		await writeFile(
			join(moduleDirectory, 'index.ts'),
			`import type {AppModule} from "@getstrata/bootstrap/contracts";
import {policyResource} from "@getstrata/core/auth/policy";
import {policies} from "../../policies/register.ts";
const module:AppModule={name:"policy-fixture",routes(context){
  const resource=policyResource(policies,"inventory");
  return {
    "/policy-fixture":context.kernel.route(async()=>new Response("allowed"),{policy:{resource,action:"viewAny"}}),
    "/policy-denied":context.kernel.route(async()=>new Response("unreachable"),{policy:{resource,action:"create"}}),
  };
}};
export default module;
`,
		);
		await installPackedGeneratedApp(app);
		const checked = Bun.spawnSync([process.execPath, 'run', 'check'], {
			cwd: app,
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30000,
		});

		expect(checked.exitCode, checked.stdout.toString() + checked.stderr.toString()).toBe(0);
		const databaseUrl = await isolatedDatabaseUrl();

		process.chdir(app);
		Object.assign(process.env, {
			...isolatedRuntimeEnvironment(databaseUrl),
			APP_ENV: 'local',
			FRONTEND_MODE: 'api',
			TENANCY_DRIVER: 'none',
			MAIL_DRIVER: 'log',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
		});
		const { bootstrapApp } = await import(join(app, 'src/bootstrap/createApp.ts'));

		const boot = await bootstrapOnFreePort(bootstrapApp, {
			migrate: false,
			mode: 'http',
			server: { native: { hostname: '127.0.0.1' } },
		});

		try {
			const server = requiredServer(boot.server);

			for (const [path, status] of [
				['/policy-fixture', 200],
				['/policy-denied', 403],
			] as const) {
				const response = await fetch(`http://127.0.0.1:${server.port}${path}`);

				expect(response.status).toBe(status);
				await response.text();
			}
		} finally {
			await boot.context.dispose();
		}
	},
);
