import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { postgresAppRoleSql } from '@getstrata/core/tenant/enableTenantRls';

import {
	BUN_TYPES_RANGE,
	SUPPORTED_BUN_VERSION,
} from '../../../packages/strata-starter/src/bunRuntime.ts';
import { applyGeneratedModes } from '../../../packages/strata-starter/src/copy.ts';
import {
	appDatabaseName,
	operationsRoleName,
} from '../../../packages/strata-starter/src/databaseDefaults.ts';
import {
	generateProject,
	resolveProjectTarget,
	resolveTemplateRoot,
	runCreateStrata,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { resolveStarterPlan } from '../../../packages/strata-starter/src/prompt.ts';
import { dockerImageName } from '../../../packages/strata-starter/src/renderDocker.ts';
import { GENERATED_REDIS_MINIMUM } from '../../../packages/strata-starter/src/renderDocumentation.ts';
import { GENERATED_DEPENDENCY_VERSIONS } from '../../../packages/strata-starter/src/renderProjectMetadata.ts';
import { MINIMUM_REDIS_VERSION } from '../../../src/bootstrap/redisServerVersion.ts';

const repoRoot = join(import.meta.dir, '../../..');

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
	const directory = await mkdtemp(join(tmpdir(), 'strata-inputs-'));

	tempDirectories.push(directory);

	return directory;
}

function generateInto(targetDir: string, argv: string[] = ['--yes'], templateRoot?: string) {
	return generateProject({
		projectName: resolveProjectTarget(targetDir, '/').projectName,
		targetDir,
		layers: layersFromFlags(parseCreateStrataArgs(argv)),
		templateRoot: templateRoot ?? resolveTemplateRoot(),
	});
}

const SAFE_UNQUOTED_IDENTIFIER = /^[a-z][a-z0-9_]*$/;

describe('database names derived from project names', () => {
	test.each([
		['user', 'user_app'],
		['order', 'order_app'],
		['full', 'full_app'],
		['window', 'window_app'],
		['MyApp', 'myapp'],
		['123app', 'app_123app'],
		['my-app', 'my_app'],
		['_private', 'app__private'],
		['users', 'users'],
	])('%s -> %s', (project, database) => {
		expect(appDatabaseName(project)).toBe(database);
	});

	test('names longer than 63 bytes keep a stable, distinct hash suffix', () => {
		const long = 'c'.repeat(64);

		const name = appDatabaseName(long);

		expect(Buffer.byteLength(name)).toBe(63);
		expect(name).toMatch(/^c{46}_[0-9a-f]{16}$/);
		expect(appDatabaseName(long)).toBe(name);
		expect(appDatabaseName(`${'c'.repeat(63)}d`)).not.toBe(name);
		expect(appDatabaseName('b'.repeat(63))).toBe('b'.repeat(63));
		expect(Buffer.byteLength(operationsRoleName(long))).toBeLessThanOrEqual(63);
	});

	test('every derived name is an unquoted identifier the framework provisioning SQL accepts', () => {
		for (const project of ['user', 'MyApp', '123app', 'c'.repeat(64), 'select', 'a-b_C']) {
			const database = appDatabaseName(project);

			expect(database).toMatch(SAFE_UNQUOTED_IDENTIFIER);
			expect(() =>
				postgresAppRoleSql({ database, role: 'strata_app', password: 'change-me' }),
			).not.toThrow();
		}
	});

	test('generated environment, Compose and init SQL use the derived name', async () => {
		const root = await tempDir();

		const app = join(root, 'user');

		generateInto(app, ['--yes', '--docker']);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('@localhost:5432/user_app\n');
		expect(env).not.toMatch(/\/user\n/);
		expect(await readFile(join(app, 'docker-compose.yml'), 'utf8')).toContain(
			'POSTGRES_DB: user_app',
		);
		expect(await readFile(join(app, 'db/ensure-postgres-app-role.sql'), 'utf8')).toContain(
			'user_app',
		);
	});
});

describe('create-strata arguments', () => {
	test('a second positional argument is refused', () => {
		expect(() => parseCreateStrataArgs(['a', 'b', '--yes'])).toThrow(
			'Unexpected argument "b". Pass one project name or path',
		);
		expect(parseCreateStrataArgs(['a', '--yes']).projectName).toBe('a');
	});

	test('docker service subsets require a compatible feature and preserve explicit PostgreSQL', () => {
		expect(() =>
			layersFromFlags(
				parseCreateStrataArgs(['app', '--docker', '--docker-services', 'redis', '--yes']),
			),
		).toThrow('--docker-services redis requires a selected feature');
		expect(() =>
			layersFromFlags(parseCreateStrataArgs(['app', '--docker-services=adminer'])),
		).toThrow('adminer requires postgres');

		const layers = layersFromFlags(
			parseCreateStrataArgs(['app', '--docker-services=postgres,adminer,mailpit', '--mail=smtp']),
		);

		expect(layers.docker).toMatchObject({
			enabled: true,
			services: { postgres: true, adminer: true, mailpit: true, redis: false },
		});
	});
});

describe('existing target directories', () => {
	test('an empty directory, including the current one, is adopted', async () => {
		const root = await tempDir();

		const app = join(root, 'empty-app');

		await mkdir(app);
		generateInto(app);
		expect(existsSync(join(app, 'src/bootstrap/createApp.ts'))).toBe(true);
		expect(resolveProjectTarget('.', app)).toEqual({ projectName: 'empty-app', targetDir: app });
	});

	test('a fresh clone of an empty repository keeps its .git and leaves it out of the inventory', async () => {
		const root = await tempDir();

		const app = join(root, 'cloned');

		await mkdir(join(app, '.git'), { recursive: true });
		await writeFile(join(app, '.git/HEAD'), 'ref: refs/heads/main\n');
		generateInto(app);
		expect(await readFile(join(app, '.git/HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
		const inventory = JSON.parse(await readFile(join(app, '.strata/generator.json'), 'utf8'));

		expect(inventory.emittedArtifacts.some((path: string) => path.startsWith('.git/'))).toBe(false);
	});

	test('a directory with content is refused and left untouched', async () => {
		const root = await tempDir();

		const app = join(root, 'taken');

		await mkdir(app);
		await writeFile(join(app, 'keep.txt'), 'preserved');
		expect(() => generateInto(app)).toThrow('Output path already exists');
		expect(readdirSync(app)).toEqual(['keep.txt']);
	});

	test('a failed generation into an adopted directory removes only what it wrote', async () => {
		const root = await tempDir();

		const app = join(root, 'adopted');

		const templates = join(root, 'templates');

		await mkdir(join(app, '.git'), { recursive: true });
		await mkdir(templates);
		await writeFile(join(templates, 'tsconfig.json'), '{}\n');
		// A file where the generator needs a directory fails rendering after the copy.
		await writeFile(join(templates, 'src'), 'not a directory');
		expect(() => generateInto(app, ['--yes'], templates)).toThrow();
		expect(readdirSync(app)).toEqual(['.git']);
	});
});

describe('generated file modes', () => {
	test.each([
		['react', '0077'],
		['react', '0022'],
		['api', '0077'],
		['api', '0022'],
	])('%s under umask %s has the expected modes', async (frontend, mask) => {
		const root = await tempDir();

		const parentMode = statSync(root).mode;

		const generated = Bun.spawnSync({
			cmd: [
				'sh',
				'-c',
				'umask "$1" && shift && exec "$@"',
				'strata-umask',
				mask,
				process.execPath,
				join(repoRoot, 'packages/strata-starter/cli.ts'),
				'umask-app',
				'--yes',
				'--docker',
				`--frontend=${frontend}`,
			],
			cwd: root,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		expect(generated.stderr.toString()).toBe('');
		expect(generated.exitCode).toBe(0);
		const app = join(root, 'umask-app');

		const wrong: string[] = [];

		const visit = (directory: string) => {
			for (const entry of readdirSync(directory, { withFileTypes: true })) {
				const path = join(directory, entry.name);

				const mode = statSync(path).mode & 0o777;

				const expected = entry.isDirectory() ? 0o755 : entry.name === '.env' ? 0o600 : 0o644;

				if (mode !== expected) {
					wrong.push(`${relative(app, path)} ${mode.toString(8)}`);
				}

				if (entry.isDirectory()) {
					visit(path);
				}
			}
		};

		expect(statSync(root).mode).toBe(parentMode);
		expect(statSync(app).mode & 0o777).toBe(0o755);
		visit(app);
		expect(wrong).toEqual([]);

		const dotenv = statSync(join(app, '.env'));

		const postgresDir = statSync(join(app, 'db'));

		const postgresInit = statSync(join(app, 'db/ensure-postgres-app-role.sql'));

		expect(dotenv.isFile()).toBe(true);
		expect(dotenv.mode & 0o7777).toBe(0o600);
		expect(postgresDir.isDirectory()).toBe(true);
		expect(postgresDir.mode & 0o7777).toBe(0o755);
		expect(postgresInit.isFile()).toBe(true);
		expect(postgresInit.mode & 0o7777).toBe(0o644);
		expect(await readFile(join(app, 'docker-compose.yml'), 'utf8')).toContain(
			'./db/ensure-postgres-app-role.sql:/docker-entrypoint-initdb.d/01-strata-app-role.sql:ro',
		);
	});

	test('the image makes source readable by its non-root user without changing ownership', async () => {
		const root = await tempDir();

		const app = join(root, 'image-app');

		generateInto(app);
		const dockerfile = await readFile(join(app, 'Dockerfile'), 'utf8');

		const copy = dockerfile.indexOf('COPY . .');

		const readable = dockerfile.indexOf('-exec chmod a+rX {} +');

		expect(copy).toBeGreaterThan(-1);
		expect(readable).toBeGreaterThan(copy);
		expect(readable).toBeLessThan(dockerfile.indexOf('USER bun'));
		expect(dockerfile).not.toContain('--chown=bun');
	});
});

describe('Bun pins', () => {
	test('generated apps pin the Bun runtime and require its types as a minimum', async () => {
		expect(SUPPORTED_BUN_VERSION).toBe(
			(await readFile(join(repoRoot, '.bun-version'), 'utf8')).trim(),
		);
		expect(BUN_TYPES_RANGE).toBe(`~${SUPPORTED_BUN_VERSION}`);
		const root = await tempDir();

		const app = join(root, 'pinned');

		generateInto(app);
		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));

		expect(manifest.devDependencies['@types/bun']).toBe(BUN_TYPES_RANGE);
		expect(manifest.overrides['bun-types']).toBe(BUN_TYPES_RANGE);

		expect(Bun.semver.satisfies('1.5.1', manifest.devDependencies['@types/bun'])).toBe(true);

		for (const later of ['1.6.0', '2.0.0']) {
			expect(Bun.semver.satisfies(later, manifest.devDependencies['@types/bun'])).toBe(false);
		}

		expect(Bun.semver.satisfies('1.4.5', manifest.devDependencies['@types/bun'])).toBe(false);
		expect(await readFile(join(app, '.bun-version'), 'utf8')).toBe(`${SUPPORTED_BUN_VERSION}\n`);
		expect(await readFile(join(app, 'Dockerfile'), 'utf8')).toContain(
			`FROM oven/bun:${SUPPORTED_BUN_VERSION}-slim AS runtime`,
		);
	});
});

describe('generated dependency ranges', () => {
	test('every third-party package stays on its tested major; Strata stays on one major', async () => {
		const root = await tempDir();

		const app = join(root, 'ranges');

		generateInto(app, ['--frontend=react', '--passkeys', '--saml', '--yes']);
		const manifest = JSON.parse(await readFile(join(app, 'package.json'), 'utf8')) as Record<
			'dependencies' | 'devDependencies' | 'overrides',
			Record<string, string>
		>;

		const ranges = {
			...manifest.dependencies,
			...manifest.devDependencies,
			...manifest.overrides,
		};

		expect(Object.keys(ranges).sort()).toEqual(
			[
				'@getstrata/bootstrap',
				'@getstrata/cli',
				'@getstrata/core',
				'@types/bun',
				'bun-types',
				...Object.keys(GENERATED_DEPENDENCY_VERSIONS),
			].sort(),
		);

		// The release this checkout is on, so the expectation follows every version bump.
		const release = (
			(await Bun.file(
				join(import.meta.dir, '../../../packages/strata-core/package.json'),
			).json()) as { version: string }
		).version;

		const nextMajor = `${Number(release.split('.')[0]) + 1}.0.0`;

		for (const [name, range] of Object.entries(ranges)) {
			if (name.startsWith('@getstrata/')) {
				expect(range, name).toBe(`^${release}`);
				expect(Bun.semver.satisfies(nextMajor, range), name).toBe(false);
				continue;
			}

			// A fresh install without a lockfile must not resolve an untested major.
			const tested = /^[\^~](\d+)\.\d+\.\d+$/.exec(range)?.[1];

			expect(tested, `${name}: ${range}`).toBeDefined();
			expect(Bun.semver.satisfies(`${Number(tested) + 1}.0.0`, range), name).toBe(false);
		}

		for (const [name, version] of Object.entries(GENERATED_DEPENDENCY_VERSIONS)) {
			expect(ranges[name], name).toBe(`^${version}`);
		}
	});

	test('minimums the repository also installs match the versions its bun.lock resolves', async () => {
		const lock = Bun.JSONC.parse(await readFile(join(repoRoot, 'bun.lock'), 'utf8')) as {
			packages: Record<string, [string]>;
		};

		const shared = Object.entries({
			...GENERATED_DEPENDENCY_VERSIONS,
			'@types/bun': SUPPORTED_BUN_VERSION,
		}).filter(([name]) => lock.packages[name] !== undefined);

		expect(shared.map(([name]) => name).sort()).toEqual([
			'@node-saml/node-saml',
			'@simplewebauthn/server',
			'@types/bun',
			'typescript',
		]);

		for (const [name, version] of shared) {
			expect(lock.packages[name]?.[0], name).toBe(`${name}@${version}`);
		}
	});
});

describe('generated README', () => {
	test('states that /metrics needs METRICS_TOKEN in every environment', async () => {
		const root = await tempDir();

		const app = join(root, 'metered');

		generateInto(app, ['--yes', '--metrics']);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).not.toContain('Production requires `Authorization: Bearer <METRICS_TOKEN>`');
		expect(readme).toContain(
			'The token is required in every environment whenever `METRICS_TOKEN` is set, and the generated `.env` sets one',
		);
		expect(readme).toContain(
			`Bun >=${SUPPORTED_BUN_VERSION} is required, as is PostgreSQL 19 or newer and, whenever \`REDIS_URL\` is set, Redis 8.12 or newer (boot refuses an older server); later patch, minor and major releases of each are accepted.`,
		);
		expect(readme).toContain(
			'Packages in `package.json` use caret ranges on the majors this app was tested with (the Bun types follow the pinned Bun minor)',
		);
		expect(readme).not.toContain('are minimums with no upper bound');
	});

	test('deploy commands use a valid Docker image name for any project name', async () => {
		expect(dockerImageName('MyApp')).toBe('myapp');
		expect(dockerImageName('my_App--2')).toBe('my-app-2');
		expect(dockerImageName('__')).toBe('app');
		const root = await tempDir();

		const app = join(root, 'Shop_Front');

		generateInto(app);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain('docker build -t shop-front .');
		expect(readme).not.toContain('docker build -t Shop_Front');
	});
});

describe('explicit modes for a generated tree', () => {
	test('keeps executables, private dotenv files, local artifacts and links as they must be', async () => {
		const root = await tempDir();

		await mkdir(join(root, 'scripts'), { recursive: true });
		await mkdir(join(root, 'node_modules/pkg'), { recursive: true });
		await writeFile(join(root, 'scripts/run.sh'), '#!/bin/sh\n');
		await writeFile(join(root, 'README.md'), '# app\n');
		await writeFile(join(root, '.env'), 'A=1\n');
		await writeFile(join(root, '.env.local'), 'A=1\n');
		await writeFile(join(root, '.env.example'), 'A=\n');
		await writeFile(join(root, 'node_modules/pkg/index.js'), '');
		symlinkSync('README.md', join(root, 'link.md'));
		chmodSync(join(root, 'scripts/run.sh'), 0o700);
		chmodSync(join(root, 'README.md'), 0o600);
		chmodSync(join(root, '.env.example'), 0o600);
		chmodSync(join(root, 'node_modules/pkg/index.js'), 0o600);
		chmodSync(join(root, 'scripts'), 0o700);
		chmodSync(root, 0o700);

		applyGeneratedModes(root, false);
		const mode = (path: string) => statSync(join(root, path)).mode & 0o777;

		expect(mode('.')).toBe(0o700);
		expect(mode('scripts')).toBe(0o755);
		expect(mode('scripts/run.sh')).toBe(0o755);
		expect(mode('README.md')).toBe(0o644);
		expect(mode('.env')).toBe(0o600);
		expect(mode('.env.local')).toBe(0o600);
		expect(mode('.env.example')).toBe(0o644);
		expect(mode('node_modules/pkg/index.js')).toBe(0o600);

		applyGeneratedModes(root);
		expect(mode('.')).toBe(0o755);
	});
});

describe('generated server minimums', () => {
	test('the README and AGENTS.md name the Redis and PostgreSQL minimums boot enforces', async () => {
		expect(GENERATED_REDIS_MINIMUM).toBe(
			`${MINIMUM_REDIS_VERSION.major}.${MINIMUM_REDIS_VERSION.minor}`,
		);
		const root = await tempDir();

		const app = join(root, 'servers');

		generateInto(app);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		const agents = await readFile(join(app, 'AGENTS.md'), 'utf8');

		expect(readme).toContain(
			'PostgreSQL 19 or newer and, whenever `REDIS_URL` is set, Redis 8.12 or newer (boot refuses an older server)',
		);
		expect(agents).toContain(
			'Servers: PostgreSQL 19 or newer, and Redis 8.12 or newer whenever REDIS_URL is set;',
		);
	});
});

test('the starter configures HTTP probes outside its shared web and worker image', async () => {
	const root = await tempDir();

	const app = join(root, 'prod-workers');

	generateInto(app, ['--yes', '--docker', '--queue=redis']);

	const dockerfile = await readFile(join(app, 'Dockerfile'), 'utf8');

	const compose = await readFile(join(app, 'docker-compose.yml'), 'utf8');

	const config = await readFile(join(app, 'src/config/app.ts'), 'utf8');

	expect(dockerfile).not.toContain('HEALTHCHECK');
	expect(compose).toContain("'/ready'");
	expect(compose).toContain('  queue:\n');
	expect(compose).toContain('"queue:work"');
	expect(compose).toContain('  outbox:\n');
	expect(compose).toContain('"outbox:work"');
	expect(config).toContain('"APP_KEY_PREFIX": "prod-workers"');
});

test('unattended generation requires consent and validates conflicting options before writing', async () => {
	const root = await tempDir();

	const launch = (...argv: string[]) =>
		Bun.spawnSync({
			cmd: [process.execPath, join(repoRoot, 'packages/strata-starter/cli.ts'), ...argv],
			cwd: root,
			stdio: ['ignore', 'pipe', 'pipe'],
		});

	for (const [argv, error] of [
		[['app'], 'Pass --yes'],
		[['app', '--yes', '--docker', '--no-docker'], 'Conflicting options'],
		[['app', '--yes', '--no-docker', '--docker-services=postgres'], 'Conflicting options'],
		[['app', '--yes', '--registration', '--no-registration'], 'Conflicting options'],
		[['app', '--yes', '--frontend=api', '--frontend=react'], 'Specify --frontend only once'],
		[['app', '--frontend', '--yes'], 'Missing value for --frontend'],
	] as const) {
		const output = launch(...argv);

		expect(output.exitCode).toBe(1);
		expect(output.stderr.toString()).toContain(error);
	}

	expect(readdirSync(root)).toEqual([]);

	const version = launch('--version');

	expect(version.exitCode).toBe(0);
	expect(version.stdout.toString()).toMatch(/^create-strata \d+\.\d+\.\d+/);
	const generated = launch(
		'app',
		'--yes',
		'--frontend=api',
		'--no-docker',
		'--api-tokens',
		'--saml',
	);

	expect(generated.exitCode).toBe(0);
	expect(generated.stderr.toString()).toContain('API apps already use bearer tokens');
	expect(generated.stderr.toString()).toContain('Ignoring --saml');
	expect(readdirSync(root)).toEqual(['app']);

	const nested = Bun.spawnSync({
		cmd: [
			process.execPath,
			join(repoRoot, 'packages/strata-starter/cli.ts'),
			'misspelling',
			'--yes',
		],
		cwd: join(root, 'app'),
		stdio: ['ignore', 'pipe', 'pipe'],
	});

	expect(nested.exitCode).toBe(1);
	expect(nested.stderr.toString()).toContain('already a Strata project');
	expect(existsSync(join(root, 'app/misspelling'))).toBe(false);
});

test('upgrade planning rejects ambiguous inventory, incompatible layers and nested projects', async () => {
	const root = await tempDir();

	const app = join(root, 'sample');

	generateInto(app, ['--yes', '--frontend=api', '--no-docker']);
	const path = join(app, 'strata.layers.json');

	const inventory = join(app, '.strata/generator.json');

	const choices = JSON.parse(await readFile(path, 'utf8'));

	const output = spyOn(console, 'log').mockImplementation(() => {});

	const error = spyOn(console, 'error').mockImplementation(() => {});

	const plan = () => runCreateStrata(['upgrade:plan'], app);

	try {
		expect(await runCreateStrata(['accidental', '--yes'], app)).toBe(1);
		expect(existsSync(join(app, 'accidental'))).toBe(false);
		expect(await runCreateStrata(['upgrade:plan', '--force'], app)).toBe(1);
		expect(await plan()).toBe(0);
		expect(output.mock.calls.at(-1)?.[0]).toContain('--no-docker');
		const historical = JSON.stringify({ version: 1, emittedArtifacts: ['src/app.ts'] });

		await writeFile(inventory, historical);
		expect(await plan()).toBe(1);
		expect(error.mock.calls.flat().join(' ')).toContain(
			'pre-10 prototype, start with a fresh project and database',
		);
		expect(await readFile(inventory, 'utf8')).toBe(historical);
		await writeFile(inventory, JSON.stringify({ version: 1, starter: '^10.0.0' }));
		expect(await plan()).toBe(1);
		await writeFile(inventory, JSON.stringify({ version: 1, starter: '9.0.0' }));
		expect(await plan()).toBe(0);
		expect(output.mock.calls.at(-2)?.[0]).toContain('fresh project');
		output.mockClear();
		for (const invalid of [
			{},
			{ ...choices, name: '../other' },
			{ ...choices, layers: { ...choices.layers, auth: 'cookie' } },
		]) {
			await writeFile(path, JSON.stringify(invalid));
			expect(await plan()).toBe(1);
			expect(output).not.toHaveBeenCalled();
		}

		expect(error.mock.calls.flat().join(' ')).toContain('cannot be reproduced');
	} finally {
		output.mockRestore();
		error.mockRestore();
	}
});

test('upgrade:plan prints an exact reference command without touching the app', async () => {
	const root = await tempDir();

	const app = join(root, 'sample');

	const cli = join(repoRoot, 'packages/strata-starter/cli.ts');

	generateInto(app, [
		'--yes',
		'--frontend=react',
		'--api-tokens',
		'--tenancy=rls',
		'--queue=redis',
		'--mail=smtp',
		'--docker-services=postgres,adminer',
		'--registration',
		'--passkeys',
		'--oidc',
		'--scim',
		'--ci=github',
	]);

	const layersPath = join(app, 'strata.layers.json');

	const inventoryPath = join(app, '.strata/generator.json');

	const originalLayers = await readFile(layersPath, 'utf8');

	const originalInventory = await readFile(inventoryPath, 'utf8');

	const launch = (...args: string[]) =>
		Bun.spawnSync([process.execPath, cli, ...args], { cwd: app });

	expect(await runCreateStrata(['upgrade:plan'], app)).toBe(0);
	const plan = launch('upgrade:plan');

	const preview = launch('upgrade:diff');

	expect(preview.exitCode).toBe(0);
	expect(preview.stdout.toString()).not.toContain('.env\n');
	expect(launch('upgrade:diff', '--force').exitCode).toBe(1);

	expect(plan.exitCode).toBe(0);
	expect(readdirSync(root)).toEqual(['sample']);
	expect(await readFile(layersPath, 'utf8')).toBe(originalLayers);
	expect(await readFile(inventoryPath, 'utf8')).toBe(originalInventory);
	expect(existsSync(join(app, '.env'))).toBe(false);

	const command = plan.stdout.toString().trim().split('\n').at(-1)?.split(' ') ?? [];

	const [runner, generator, target = '', ...flags] = command;

	expect(runner).toBe('bunx');
	expect(generator).toBe(`create-strata@${JSON.parse(originalInventory).starter}`);
	expect(target).toMatch(/^\.\.\/strata-reference-\d+\.\d+\.\d+\/sample$/);
	expect(launch(target, ...flags).exitCode).toBe(0);
	expect(await readFile(join(app, target, 'strata.layers.json'), 'utf8')).toBe(originalLayers);

	await writeFile(
		inventoryPath,
		JSON.stringify({ ...JSON.parse(originalInventory), starter: '9.0.0' }),
	);
	const prototype = launch('upgrade:plan');

	expect(prototype.exitCode).toBe(0);
	expect(prototype.stdout.toString()).toContain('Start with a fresh project and database.');

	const incompatible = JSON.parse(originalLayers);

	incompatible.layers.tenancy = 'column';
	await writeFile(layersPath, JSON.stringify(incompatible));

	expect(launch('upgrade:plan').stderr.toString()).toContain('Invalid starter tenancy.');
});

test('the wizard applies an explicit Docker subset after choosing its queue and cache', async () => {
	const layers = await resolveStarterPlan(
		parseCreateStrataArgs(['interactive', '--frontend=api', '--docker-services=postgres,redis']),
		{
			async select(message, _options, defaultValue) {
				if (message === 'Queue') {
					const redis = _options.find(({ value }) => value === 'redis');

					if (redis) {
						return redis.value;
					}
				}

				return defaultValue;
			},
			async question(_message, defaultValue) {
				return defaultValue ?? '';
			},
			async confirm(_message, defaultValue) {
				return defaultValue ?? false;
			},
			async multiSelect() {
				return [];
			},
			close() {},
		},
	);

	expect(layers.projectName).toBe('interactive');
	expect(layers.layers.queue).toBe('redis');
	expect(layers.layers.docker.services).toMatchObject({
		postgres: true,
		redis: true,
		mailpit: false,
	});
});

test('upgrade:diff compares the target inventory without exposing local content or following links', async () => {
	const root = await tempDir();

	const app = join(root, 'shop');

	const run = (...args: string[]) =>
		Bun.spawnSync([process.execPath, join(repoRoot, 'packages/strata-starter/cli.ts'), ...args], {
			cwd: app,
		});

	generateProject(
		{
			projectName: 'shop',
			targetDir: app,
			templateRoot: resolveTemplateRoot(),
			layers: layersFromFlags(parseCreateStrataArgs(['--yes'])),
		},
		'bun',
	);
	expect(run('upgrade:diff').stdout.toString().trim()).toBe('No starter file differences.');
	const readme = join(app, 'README.md');

	const inventory = join(app, '.strata/generator.json');

	const previous = JSON.parse(await readFile(inventory, 'utf8'));

	previous.emittedArtifacts.push('src/old.ts', '../private');
	await writeFile(inventory, JSON.stringify(previous));
	await writeFile(readme, 'private work');
	await rm(join(app, 'AGENTS.md'));
	const output = spyOn(console, 'log').mockImplementation(() => {});

	try {
		expect(await runCreateStrata(['upgrade:diff'], app)).toBe(0);
		const report = output.mock.calls.flat().join('\n');

		expect(report).toContain('changed README.md');
		expect(report).toContain('missing AGENTS.md');
		expect(report).toContain('previous only "src/old.ts"');
		expect(report).not.toContain('private work');
	} finally {
		output.mockRestore();
	}
	expect(await readFile(readme, 'utf8')).toBe('private work');
	symlinkSync(readme, join(app, 'AGENTS.md'));
	expect(run('upgrade:diff').exitCode).toBe(1);
});

test('Docker instructions distinguish external Redis from a generated service', async () => {
	const root = await tempDir();

	for (const services of ['postgres', 'postgres,redis']) {
		const app = join(root, services.includes('redis') ? 'internal' : 'external');

		generateInto(app, ['--yes', '--cache=redis', '--mail=smtp', '--docker-services=' + services]);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		const compose = await readFile(join(app, 'docker-compose.yml'), 'utf8');

		const redis = compose.includes('  redis:');

		expect(redis).toBe(services.includes('redis'));
		expect(readme.includes('Set `REDIS_PASSWORD` on the Compose service')).toBe(redis);
		expect(readme.includes('Set the Redis service password')).toBe(redis);
		expect(readme.includes('an external Redis server')).toBe(!redis);
	}
});
