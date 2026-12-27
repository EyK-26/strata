import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, existsSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PassThrough } from 'node:stream';

import { postgresAppRoleSql } from '#core/tenant/postgresAppRole';

import {
	BUN_TYPES_RANGE,
	SUPPORTED_BUN_VERSION,
} from '../../../packages/create-strata/src/bunRuntime.ts';
import { applyGeneratedModes } from '../../../packages/create-strata/src/copy.ts';
import {
	appDatabaseName,
	operationsRoleName,
} from '../../../packages/create-strata/src/databaseDefaults.ts';
import { decide } from '../../../packages/create-strata/src/decisions.ts';
import { parseFlags, usage } from '../../../packages/create-strata/src/flags.ts';
import {
	generateProject,
	resolveProjectTarget,
	resolveTemplateRoot,
	runCreateStrata,
} from '../../../packages/create-strata/src/generate.ts';
import { askQuestions } from '../../../packages/create-strata/src/questions.ts';
import { dockerImageName } from '../../../packages/create-strata/src/renderDocker.ts';
import { GENERATED_REDIS_MINIMUM } from '../../../packages/create-strata/src/renderDocumentation.ts';
import { GENERATED_DEPENDENCY_VERSIONS } from '../../../packages/create-strata/src/renderProjectMetadata.ts';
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
		flags: parseFlags(argv),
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

	test('generated environment and Compose use the derived name', async () => {
		const root = await tempDir();

		const app = join(root, 'user');

		generateInto(app);

		const env = await readFile(join(app, '.env.example'), 'utf8');

		expect(env).toContain('@localhost:5432/user_app\n');
		expect(env).not.toMatch(/\/user\n/);
		expect(await readFile(join(app, 'docker-compose.yml'), 'utf8')).toContain(
			'POSTGRES_DB: user_app',
		);
	});
});

describe('create-strata arguments', () => {
	test.each([
		[['a', 'b'], 'Unexpected argument "b". Pass one project name or path'],
		[['--frontnd=api'], 'Unknown option --frontnd. Did you mean --frontend?'],
		[['--tenancy-rls'], 'Unknown option --tenancy-rls.'],
		[['--wrong'], 'Unknown option --wrong. Pass --help to list the flags.'],
		[['-x'], 'Unknown option -x.'],
		[['--frontend=api', '--frontend=react'], 'Specify --frontend only once.'],
		[['--scim', '--scim'], 'Specify --scim only once.'],
		[['-y', '--yes'], 'Specify --yes only once.'],
		[['--scim=false'], '--scim takes no value.'],
		[['--frontend'], 'Missing value for --frontend. Expected react, api.'],
		[['--frontend', '--yes'], 'Missing value for --frontend. Expected react, api.'],
		[['--cache='], 'Missing value for --cache. Expected array, redis.'],
		[['--tenancy=schema'], 'Unknown tenancy "schema". Expected none, rls.'],
		[['--queue', 'sqs'], 'Unknown queue "sqs". Expected sync, redis.'],
		[['--version', '--yes'], 'Run --version on its own.'],
	])('%j is refused', (argv, message) => {
		expect(() => parseFlags(argv)).toThrow(message);
	});

	test('the flags given are returned under their own names, with the directory', () => {
		expect(
			parseFlags(['shop', '-y', '--frontend', 'api', '--queue=redis', '--api-tokens']),
		).toEqual({
			directory: 'shop',
			yes: true,
			frontend: 'api',
			queue: 'redis',
			'api-tokens': true,
		});
		expect(parseFlags([])).toEqual({});
		expect(parseFlags(['-h'])).toEqual({ help: true });
	});

	test('--help lists every flag with its choices', () => {
		const text = usage();

		for (const line of [
			'--frontend react|api',
			'--tenancy none|rls',
			'--cache array|redis',
			'--queue sync|redis',
			'--mail log|smtp',
			'--ci none|github',
			'--registration',
			'--passkeys',
			'--api-tokens',
			'--github',
			'--oidc',
			'--saml',
			'--scim',
			'--billing',
			'--webhooks',
			'--metrics',
			'-y, --yes',
			'-h, --help',
			'--version',
		]) {
			expect(text).toContain(line);
		}
	});

	test('a React app signs in with sessions, an API app with tokens', () => {
		expect(decide({})).toMatchObject({ cookie: true, token: false, services: ['postgres'] });
		expect(decide({ 'api-tokens': true })).toMatchObject({ cookie: true, token: true });
		expect(decide({ frontend: 'api' })).toMatchObject({ cookie: false, token: true });
		expect(decide({ cache: 'redis', mail: 'smtp' }).services).toEqual([
			'postgres',
			'redis',
			'mailpit',
		]);
		// Public signup and passkeys are choices of their own.
		expect(decide({}).extras).toMatchObject({ registration: false, passkeys: false });
		expect(decide({ frontend: 'api', registration: true }).extras.registration).toBe(true);
		expect(Object.isFrozen(decide({}))).toBe(true);
		expect(Object.isFrozen(decide({}).extras)).toBe(true);
		expect(Object.isFrozen(decide({}).services)).toBe(true);
	});
});

describe('questions', () => {
	async function ask(flags: Parameters<typeof askQuestions>[0], answers: Array<string | null>) {
		const input = new PassThrough();

		const output = new PassThrough();

		const asked: string[] = [];

		output.on('data', (chunk) => {
			const text = String(chunk);

			if (!/\?|\): /.test(text)) {
				return;
			}

			asked.push(text);
			const answer = answers.shift();

			setImmediate(() => (answer === null ? input.end() : input.write(`${answer}\n`)));
		});

		const check = (directory: string) => resolveProjectTarget(directory, '/');

		return { result: await askQuestions(flags, input, output, check), asked };
	}

	test('empty answers take the defaults', async () => {
		const { result, asked } = await ask({}, ['', '', '']);

		expect(result).toEqual({ directory: 'strata-app', frontend: 'react', tenancy: 'none' });
		expect(asked).toHaveLength(3);
	});

	test('only what no flag set is asked, and an unknown answer is asked again', async () => {
		const { result, asked } = await ask({ directory: 'shop' }, ['vue', 'API', 'yes']);

		expect(result).toEqual({ directory: 'shop', frontend: 'api', tenancy: 'rls' });
		expect(asked).toHaveLength(3);
		expect((await ask({ directory: 'a', frontend: 'api', tenancy: 'rls' }, [])).asked).toEqual([]);
	});

	test('a directory name that cannot be a project is asked again at once', async () => {
		const { result, asked } = await ask({}, ['bad name', 'shop', 'api', 'no']);

		expect(result).toEqual({ directory: 'shop', frontend: 'api', tenancy: 'none' });
		expect(asked.slice(0, 2)).toEqual(['Directory (strata-app): ', 'Directory (strata-app): ']);
		expect(asked).toHaveLength(4);
	});

	test('a sign-in that needs the React pages leaves the frontend unasked', async () => {
		for (const provider of ['github', 'oidc', 'saml'] as const) {
			const { result, asked } = await ask({ directory: 'shop', [provider]: true }, ['no']);

			expect(result).toMatchObject({ frontend: 'react', tenancy: 'none' });
			expect(asked).toEqual([expect.stringContaining('workspaces')]);
		}
	});

	test('input that ends before the last answer gives no flags', async () => {
		expect((await ask({}, ['shop', null])).result).toBeUndefined();
	});

	/** Streams that say they are a terminal, and press the next of `keys` at each question. */
	function terminal(...keys: string[]) {
		const stdin = Object.assign(new PassThrough(), { isTTY: true });

		const stdout = Object.assign(new PassThrough(), { isTTY: true });

		stdout.on('data', (chunk) => {
			if (/\?|\): /.test(String(chunk))) {
				const key = keys.shift();

				setImmediate(() => stdin.write(key ?? ''));
			}
		});

		return { stdin, stdout };
	}

	test('on a terminal the answers decide the app, and Ctrl+C writes nothing', async () => {
		const root = await tempDir();

		const log = spyOn(console, 'log').mockImplementation(() => {});

		const error = spyOn(console, 'error').mockImplementation(() => {});

		try {
			const piped = { stdin: new PassThrough(), stdout: new PassThrough() };

			expect(await runCreateStrata([], root, piped)).toBe(1);
			expect(error).toHaveBeenLastCalledWith(expect.stringContaining('Pass --yes'));

			expect(await runCreateStrata([], root, terminal('\x03'))).toBe(130);
			expect(error).toHaveBeenLastCalledWith('\nCancelled; nothing was written.');
			expect(readdirSync(root)).toEqual([]);

			for (const [args, refusal] of [
				[['bad name'], 'Project name must contain only'],
				[['shop', '--github', '--frontend', 'api'], '--github'],
			] as const) {
				const streams = terminal();

				const asks = spyOn(streams.stdout, 'write');

				expect(await runCreateStrata([...args], root, streams)).toBe(1);
				expect(error).toHaveBeenLastCalledWith(expect.stringContaining(refusal));
				expect(asks).not.toHaveBeenCalled();
			}

			expect(
				await runCreateStrata(
					['--tenancy', 'none'],
					root,
					terminal('bad name\r', 'shop\r', 'api\r'),
				),
			).toBe(0);
			expect(existsSync(join(root, 'shop/src/app.ts'))).toBe(true);
			expect(existsSync(join(root, 'shop/resources'))).toBe(false);
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	});

	test('a failure other than the end of input is reported', async () => {
		const output = new PassThrough();

		const write = output.write.bind(output);

		output.write = () => {
			output.write = write;
			throw new Error('the terminal is gone');
		};

		await expect(askQuestions({}, new PassThrough(), output, () => {})).rejects.toThrow(
			'the terminal is gone',
		);
	});

	test.each([
		['Ctrl+C', '\x03'],
		['the end of input', '\x04'],
	])('%s on a terminal exits 130 and writes nothing', async (_name, key) => {
		const root = await tempDir();

		let text = '';

		let sent = false;

		const child = Bun.spawn([process.execPath, join(repoRoot, 'packages/create-strata/cli.ts')], {
			cwd: root,
			terminal: {
				data(terminal, chunk) {
					text += new TextDecoder().decode(chunk);

					if (!sent && text.includes('Directory (strata-app): ')) {
						sent = true;
						terminal.write(key);
					}
				},
			},
		});

		expect(await child.exited).toBe(130);
		child.terminal?.close();
		expect(text).toContain('Cancelled; nothing was written.');
		expect(readdirSync(root)).toEqual([]);
	});
});

describe('existing target directories', () => {
	test('an empty directory, including the current one, is adopted', async () => {
		const root = await tempDir();

		const app = join(root, 'empty-app');

		await mkdir(app);
		generateInto(app);
		expect(existsSync(join(app, 'src/app.ts'))).toBe(true);
		expect(resolveProjectTarget('.', app)).toEqual({ projectName: 'empty-app', targetDir: app });
	});

	test('a fresh clone of an empty repository keeps its .git and leaves it out of the inventory', async () => {
		const root = await tempDir();

		const app = join(root, 'cloned');

		await mkdir(join(app, '.git'), { recursive: true });
		await writeFile(join(app, '.git/HEAD'), 'ref: refs/heads/main\n');
		generateInto(app);
		expect(await readFile(join(app, '.git/HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
	});

	test('a directory with content is refused and left untouched', async () => {
		const root = await tempDir();

		const app = join(root, 'taken');

		await mkdir(app);
		await writeFile(join(app, 'keep.txt'), 'preserved');
		expect(() => generateInto(app)).toThrow('Output path already exists');
		expect(readdirSync(app)).toEqual(['keep.txt']);
	});

	test('a target that cannot be created fails with the reason of the file system', async () => {
		const root = await tempDir();

		expect(() => generateInto(join(root, 'a'.repeat(300)))).toThrow('ENAMETOOLONG');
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
				join(repoRoot, 'packages/create-strata/cli.ts'),
				'umask-app',
				'--yes',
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

		expect(statSync(join(app, '.env')).mode & 0o7777).toBe(0o600);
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
	test('every third-party package stays on its tested major; Strata is pinned to its release', async () => {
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
				'@getstrata/framework',
				'@types/bun',
				'bun-types',
				...Object.keys(GENERATED_DEPENDENCY_VERSIONS),
			].sort(),
		);

		// The release this checkout is on, so the expectation follows every version bump.
		const release = (
			(await Bun.file(
				join(import.meta.dir, '../../../packages/strata-framework/package.json'),
			).json()) as { version: string }
		).version;

		for (const [name, range] of Object.entries(ranges)) {
			if (name.startsWith('@getstrata/')) {
				expect(range, name).toBe(release);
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
			'@types/react',
			'@types/react-dom',
			'react',
			'react-dom',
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
	test('the README names the Redis and PostgreSQL minimums boot enforces', async () => {
		expect(GENERATED_REDIS_MINIMUM).toBe(
			`${MINIMUM_REDIS_VERSION.major}.${MINIMUM_REDIS_VERSION.minor}`,
		);
		const root = await tempDir();

		const app = join(root, 'servers');

		generateInto(app);
		const readme = await readFile(join(app, 'README.md'), 'utf8');

		expect(readme).toContain(
			'PostgreSQL 19 or newer and, whenever `REDIS_URL` is set, Redis 8.12 or newer (boot refuses an older server)',
		);
	});
});

test('the starter configures HTTP probes outside its shared web and worker image', async () => {
	const root = await tempDir();

	const app = join(root, 'prod-workers');

	generateInto(app, ['--yes', '--queue=redis']);

	const dockerfile = await readFile(join(app, 'Dockerfile'), 'utf8');

	const compose = await readFile(join(app, 'docker-compose.yml'), 'utf8');

	const env = await readFile(join(app, '.env.example'), 'utf8');

	expect(dockerfile).not.toContain('HEALTHCHECK');
	expect(compose).toContain("'/ready'");
	expect(compose).toContain('  queue:\n');
	expect(compose).toContain('"queue:work"');
	expect(compose).toContain('  outbox:\n');
	expect(compose).toContain('"outbox:work"');
	expect(env).toContain('APP_KEY_PREFIX=prod-workers');
});

test('without a terminal the questions are refused, and bad input writes nothing', async () => {
	const root = await tempDir();

	const launch = (cwd: string, ...argv: string[]) =>
		Bun.spawnSync({
			cmd: [process.execPath, join(repoRoot, 'packages/create-strata/cli.ts'), ...argv],
			cwd,
			stdio: ['ignore', 'pipe', 'pipe'],
		});

	for (const [argv, error] of [
		[['app'], 'Pass --yes'],
		[['app', '--yes', '--frontend=react', '--frontend=api'], 'Specify --frontend only once'],
		[['app', '--yes', '--frontend=api', '--saml'], 'leave out --frontend api or --saml'],
		[['make:widget', '--yes'], 'Project name must contain only'],
	] as const) {
		const output = launch(root, ...argv);

		expect(output.exitCode).toBe(1);
		expect(output.stderr.toString()).toContain(error);
	}

	expect(readdirSync(root)).toEqual([]);

	const version = launch(root, '--version');

	expect(version.exitCode).toBe(0);
	expect(version.stdout.toString()).toMatch(/^create-strata \d+\.\d+\.\d+/);
	expect(launch(root, 'app', '--yes').exitCode).toBe(0);
	expect(readdirSync(root)).toEqual(['app']);

	const nested = launch(join(root, 'app'), 'misspelling', '--yes');

	expect(nested.exitCode).toBe(1);
	expect(nested.stderr.toString()).toContain('already a Strata project');
	expect(existsSync(join(root, 'app/misspelling'))).toBe(false);
});

test('help, version and a refused argument leave an existing project unchanged', async () => {
	const root = await tempDir();

	const app = join(root, 'sample');

	generateInto(app, ['--yes', '--frontend=api']);
	const inventory = join(app, 'package.json');

	const before = await readFile(inventory, 'utf8');

	const error = spyOn(console, 'error').mockImplementation(() => {});

	const output = spyOn(console, 'log').mockImplementation(() => {});

	try {
		expect(await runCreateStrata(['--help'], app)).toBe(0);
		expect(output.mock.calls.flat().join(' ')).toContain('strata install');
		expect(await runCreateStrata(['--version'], app)).toBe(0);
		expect(output.mock.calls.at(-1)?.[0]).toMatch(/^create-strata \d+\.\d+\.\d+$/);
		expect(await runCreateStrata(['project', '--apply'], app)).toBe(1);
		expect(error.mock.calls.at(-1)?.[0]).toContain('Unknown option --apply');
		expect(await runCreateStrata(['accidental', '--yes'], app)).toBe(1);
		expect(error.mock.calls.at(-1)?.[0]).toContain('already a Strata project');
		expect(existsSync(join(app, 'accidental'))).toBe(false);
		expect(readdirSync(root)).toEqual(['sample']);
		expect(await readFile(inventory, 'utf8')).toBe(before);
	} finally {
		output.mockRestore();
		error.mockRestore();
	}
});

test('a failed generation whose cleanup also fails reports both errors', async () => {
	const target = join(await tempDir(), 'app');

	const refused = spyOn(fs, 'rmSync').mockImplementation(() => {
		throw Object.assign(new Error('busy'), { code: 'EBUSY' });
	});

	try {
		expect(() => generateInto(target, ['--yes'], join(target, 'no-templates'))).toThrow(
			'Starter generation and owned-output cleanup failed.',
		);
	} finally {
		refused.mockRestore();
	}
});
