import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { postgresAppRoleSql } from '@getstrata/core/tenant/enableTenantRls';

import {
	BUN_TYPES_RANGE,
	SUPPORTED_BUN_VERSION,
} from '../../../packages/strata-starter/src/bunRuntime.ts';
import {
	appDatabaseName,
	operationsRoleName,
} from '../../../packages/strata-starter/src/databaseDefaults.ts';
import {
	generateProject,
	resolveProjectTarget,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import { dockerImageName } from '../../../packages/strata-starter/src/renderDocker.ts';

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
		expect(
			await readFile(join(app, 'docker/postgres-init/01-strata-app-role.sql'), 'utf8'),
		).toContain('user_app');
	});
});

describe('create-strata arguments', () => {
	test('a second positional argument is refused', () => {
		expect(() => parseCreateStrataArgs(['a', 'b', '--yes'])).toThrow(
			'Unexpected argument "b". Pass one project name or path',
		);
		expect(parseCreateStrataArgs(['a', '--yes']).projectName).toBe('a');
	});

	test('docker services no selected option uses are dropped with a warning', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => {});

		try {
			const layers = layersFromFlags(
				parseCreateStrataArgs(['o1', '--docker-services', 'mailpit,adminer', '--yes']),
			);

			expect(layers.docker.enabled).toBe(false);
			expect(warn.mock.calls.map(([message]) => message)).toEqual([
				'Ignoring --docker-services mailpit: no selected option uses it (cache=array, queue=sync, mail=log).',
				'Ignoring --docker-services adminer: Adminer runs next to the postgres service; add postgres to the list.',
			]);

			warn.mockClear();
			layersFromFlags(
				parseCreateStrataArgs(['o2', '--docker-services=postgres,adminer,mailpit', '--mail=smtp']),
			);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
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
	test('generation under umask 0077 writes 0644 files, 0755 directories and a 0600 .env', async () => {
		const root = await tempDir();

		const generated = Bun.spawnSync({
			cmd: [
				'sh',
				'-c',
				`umask 077 && exec "${process.execPath}" "${join(repoRoot, 'packages/strata-starter/cli.ts')}" umask-app --yes --docker`,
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

		expect(statSync(app).mode & 0o777).toBe(0o755);
		visit(app);
		expect(wrong).toEqual([]);
		expect(existsSync(join(app, 'docker/postgres-init/01-strata-app-role.sql'))).toBe(true);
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
	test('generated apps pin the Bun runtime and its types to the repository Bun line', async () => {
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
		expect(Bun.semver.satisfies('2.0.0', manifest.devDependencies['@types/bun'])).toBe(false);
		expect(Bun.semver.satisfies('1.5.0', manifest.devDependencies['@types/bun'])).toBe(false);
		expect(await readFile(join(app, '.bun-version'), 'utf8')).toBe(`${SUPPORTED_BUN_VERSION}\n`);
		expect(await readFile(join(app, 'Dockerfile'), 'utf8')).toContain(
			`FROM oven/bun:${SUPPORTED_BUN_VERSION}-slim AS runtime`,
		);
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
		expect(readme).toContain(`pinned to \`~${SUPPORTED_BUN_VERSION}\``);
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
