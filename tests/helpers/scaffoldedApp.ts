/**
 * The generated applications of the model scaffolding tests: one per profile and test file, with
 * its own database, its packages installed and the steps a developer takes in it.
 */
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { createGeneratedCliApp } from './generatedCliApp';
import { createIsolatedPostgres } from './isolatedPostgres';

const FIELDS = [
	'name:string',
	'price:decimal',
	'active:boolean',
	'published_at:timestamp?',
	'sku:string:unique',
	'qty:integer:index',
	'ratio:float?',
	'born:date?',
	'day:date:unique',
	'ref:uuid',
	'meta:json?',
	'extra:json',
	'blob:binary?',
	'summary:text',
	'shop:belongsTo',
].join(',');

const PROFILES = [
	{ frontend: 'react', tenancy: 'rls' },
	{ frontend: 'api', tenancy: 'none' },
] as const;

function scaffoldedApp(profile: (typeof PROFILES)[number]) {
	let app: Awaited<ReturnType<typeof createGeneratedCliApp>>;

	let testDatabase: Awaited<ReturnType<typeof createIsolatedPostgres>>;

	let testEnvironment: Record<string, string>;

	beforeAll(async () => {
		app = await createGeneratedCliApp(profile);
		testDatabase = await createIsolatedPostgres('model_scaffold');

		// The application's own logins, on the test database.
		const login = (base = '') => {
			const url = new URL(testDatabase.url);

			const { username, password } = new URL(base);

			url.username = username;
			url.password = password;

			return url.href;
		};

		testEnvironment = {
			TEST_DATABASE_URL: login(app.env.DATABASE_URL),
			TEST_MIGRATION_DATABASE_URL: testDatabase.url,
			// A redis queue would need a second Redis, on TEST_REDIS_URL.
			QUEUE_DRIVER: 'sync',
			...(profile.tenancy === 'rls'
				? { TEST_OPERATIONS_DATABASE_URL: login(app.env.OPERATIONS_DATABASE_URL) }
				: {}),
		};
		await installDependencies();
	}, 120_000);

	/**
	 * The application's third-party packages, beside it where its own imports resolve them;
	 * `@getstrata/*` stays mapped to this repository's sources.
	 */
	const installDependencies = async () => {
		const manifest = JSON.parse(await readFile(join(app.directory, 'package.json'), 'utf8'));

		const dependencies = Object.entries({
			...manifest.dependencies,
			...manifest.devDependencies,
		}).filter(([name]) => !name.startsWith('@getstrata/'));

		const parent = dirname(app.directory);

		await writeFile(
			join(parent, 'package.json'),
			JSON.stringify({ private: true, dependencies: Object.fromEntries(dependencies) }),
		);
		expect(await spawn([process.execPath, 'install', '--prefer-offline'], parent)).toMatchObject({
			code: 0,
		});

		// The framework sources bring the repository's React; a page renders with one copy only.
		for (const name of profile.frontend === 'react' ? ['react', 'react-dom'] : []) {
			const installed = join(parent, 'node_modules', name);

			await rm(installed, { recursive: true, force: true });
			await symlink(resolve(import.meta.dir, '../../node_modules', name), installed);
		}
	};

	afterAll(async () => {
		// Drop the test database first: the application's logins hold grants in it.
		await testDatabase?.drop();
		await app?.close();
	}, 60_000);

	const succeed = async (...args: string[]) => {
		const result = await app.strata(args, { env: testEnvironment });

		expect(result, `strata ${args.join(' ')}\n${result.stderr}`).toMatchObject({ code: 0 });

		return result.stdout;
	};

	const spawn = async (command: string[], cwd = app.directory) => {
		const child = Bun.spawn(command, {
			cwd,
			env: { ...app.env, ...testEnvironment },
			stdout: 'pipe',
			stderr: 'pipe',
		});

		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		return { code, output: stdout + stderr };
	};

	/** `bun run check`, against the framework sources. */
	const typeCheck = async () => {
		const config = join(dirname(app.directory), 'check-tsconfig.json');

		// The framework's own language level: its sources are part of this program.
		const { compilerOptions } = JSON.parse(await readFile(app.tsconfig, 'utf8'));

		await writeFile(
			config,
			JSON.stringify({
				extends: './app/tsconfig.json',
				compilerOptions: { paths: compilerOptions.paths, lib: compilerOptions.lib },
			}),
		);

		const checked = await spawn(
			[join(dirname(app.directory), 'node_modules/.bin/tsc'), '--noEmit', '-p', config],
			dirname(app.directory),
		);

		expect(checked).toEqual({ code: 0, output: '' });
	};

	const httpTests = async (path = 'tests/feature') => {
		const result = await spawn([
			process.execPath,
			'--no-env-file',
			`--tsconfig-override=${app.tsconfig}`,
			'test',
			// The limit of this suite: other test files run on the same machine.
			'--timeout=120000',
			path,
		]);

		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain('0 fail');
		expect(result.output).not.toContain('skip');
	};

	/** Paste each printed line where its heading says, as a developer would. */
	const follow = async (printed: string) => {
		const anchors: Record<string, RegExp> = {
			'in static $fillable': /static \$fillable = \[/,
			'in the class body': /\}\) \{/,
			'in the object databaseRules() returns': /databaseRules\([^)]*\)[^{]*\{\s*return \{/,
			'in the rules': /FormRequest\.rules\(\{/,
			'in the resource': /defineJsonResource<\w+>\(\)\(\{/,
		};

		const sections = [...printed.matchAll(/^ {2}(\S+), (in [^\n]+):\n((?: {4}.*\n?)+)/gm)];

		// $fillable, both requests and the presenter.
		expect(sections.length).toBeGreaterThanOrEqual(4);
		const originals = new Map<string, string>();

		// The factory is the developer's to complete: here it stops requiring what it does not give.
		const factory = /may need the new columns too: (\S+Factory\.ts)/.exec(printed)?.[1];

		if (factory) {
			const path = join(app.directory, factory);

			const source = await readFile(path, 'utf8');

			originals.set(path, source);
			await writeFile(
				path,
				source.replace(/type (\w+Record) =([\s\S]*?);\n\n/, 'type $1 = Partial<$2>;\n\n'),
			);
		}

		// And the test's to send: a store request wants each nullable field present.
		const test = /may need the new columns too: .*?(\S+\.test\.ts)/.exec(printed)?.[1];

		const wanted = [...printed.matchAll(/^ {4}(\w+): \[rule\.nullable\(\)/gm)].map(
			([, name]) => `  ${name}: null,\n`,
		);

		if (test && wanted.length) {
			const path = join(app.directory, test);

			const source = await readFile(path, 'utf8');

			originals.set(path, source);
			await writeFile(
				path,
				source.replace('const values = {\n', `const values = {\n${wanted.join('')}`),
			);
		}

		for (const [, file = '', heading = '', lines = ''] of sections) {
			const path = join(app.directory, file);

			let source = await readFile(path, 'utf8');

			if (!originals.has(path)) {
				originals.set(path, source);
			}

			const [, names, module] = /\(import (.+) from "([^"]+)"\)/.exec(heading) ?? [];

			const anchor = anchors[heading.replace(/ \(import .*/, '')];

			const at = anchor?.exec(source);

			expect(at, `${file}: ${heading}`).toBeTruthy();
			const end = (at?.index ?? 0) + (at?.[0].length ?? 0);

			source = `${source.slice(0, end)}\n${lines}${source.slice(end)}`;

			// Exactly as printed: a name the file imports already would not compile.
			if (names) {
				source = `import { ${names} } from "${module}";\n${source}`;
			}

			await writeFile(path, source);
		}

		/** Take the pasted lines out again. */
		return async () => {
			for (const [path, source] of originals) {
				await writeFile(path, source);
			}
		};
	};

	// The printed methods, pasted into the models as written.
	const paste = async (printed: string) => {
		for (const [, file = '', lines = ''] of printed.matchAll(/add to (\S+):\n((?: {2}.*\n)+)/g)) {
			const path = join(app.directory, file);

			const source = await readFile(path, 'utf8');

			// Exactly as printed, imports included.
			const printedImports = lines.split('\n').filter((line) => line.trim().startsWith('import '));

			const method = lines.split('\n').find((line) => line.includes('return this.'));

			const header = printedImports.map((line) => line.trim()).join('\n');

			await writeFile(
				path,
				`${header}\n${source.replace(/(?:\{\}|\n\})\n$/, (end) => `${end === '{}\n' ? '{' : ''}\n${method}\n}\n`)}`,
			);
		}
	};

	/** `Shop` and a `Product` with a field of every kind, migrated for the app and its tests. */
	const addCatalog = async () => {
		await succeed('make:model', 'Shop', '-a', '--fields=name:string:unique,notes:text?');
		await succeed('make:model', 'Product', '-a', `--fields=${FIELDS}`);
		await succeed('migrate');
		await succeed('migrate', '--test');
	};

	return {
		profile,
		/** The application, its test database and the variables its commands get. */
		get app() {
			return app;
		},
		get database() {
			return testDatabase;
		},
		get environment() {
			return testEnvironment;
		},
		succeed,
		typeCheck,
		httpTests,
		follow,
		paste,
		addCatalog,
	};
}

/** `tests` once per profile, each time against an application of its own. */
function describeScaffoldedApps(
	subject: string,
	tests: (project: ReturnType<typeof scaffoldedApp>) => void,
): void {
	for (const profile of PROFILES) {
		describe(`${subject} in a generated ${profile.frontend} app, tenancy ${profile.tenancy}`, () => {
			tests(scaffoldedApp(profile));
		});
	}
}

export { describeScaffoldedApps, FIELDS };
