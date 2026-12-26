#!/usr/bin/env bun
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
/**
 * Release check over the packed @getstrata/framework tarball, installed outside the repository
 * (the repository's path aliases would hide every defect here), hoisted and isolated, once with
 * none of the optional peers and once with all of them:
 *
 * 1. Every public path imports cold, on its own and in any order, and exports the names its
 *    source file exports, each name with one value across the paths. Nothing else resolves.
 * 2. Declarations: `tsc --skipLibCheck false` under `moduleResolution` bundler and nodenext, a
 *    third pass with common strict flags, and none of them reaches the framework's own assembly.
 * 3. Dependencies: every bare import in the published files of both packages is the package
 *    itself, a declared dependency or peer, or a Bun or Node builtin.
 * 4. Runtime: under Node.js every path fails with the "requires Bun" message.
 * 5. Application: it boots, builds a hydrating page with `strata build`, types its route names,
 *    and is offered no auto-import of ours but the listed names.
 * 6. Docs samples: the TypeScript blocks of the guides in DOCS_SAMPLE_FILES compile, with the
 *    names they assume declared in DOCS_SAMPLE_PRELUDE, and the imports of every other sample
 *    resolve.
 */
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { internalNamesReachable } from './declaration-surface';
import { autoImportOffers } from './editor-completions';
import { outdatedBunMessage, unsupportedRuntimeMessage } from './runtime-guard';

const ROOT = join(import.meta.dir, '..');

const PACKAGE = '@getstrata/framework';

/** Where the published declarations of the public paths are. */
const TYPES = 'dist/types/packages/strata-framework/src';

interface Manifest {
	name: string;
	version: string;
	exports?: Record<string, unknown>;
	imports?: Record<string, string>;
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	engines: { bun: string };
}

type Run = { exitCode: number; output: string };

async function run(command: string[], cwd: string, env?: Record<string, string>): Promise<Run> {
	const child = Bun.spawn(command, {
		cwd,
		env: { ...process.env, ...env },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	return { exitCode, output: `${stdout}${stderr}` };
}

async function installedVersion(name: string): Promise<string> {
	const manifest = JSON.parse(
		await readFile(join(ROOT, 'node_modules', name, 'package.json'), 'utf8'),
	) as { version: string };

	return manifest.version;
}

/** A preload under which every module of the package reads an older Bun's version. */
const OLDER_BUN = `Bun.plugin({
  name: 'older-bun',
  setup(build) {
    build.onLoad({ filter: /[\\\\/]framework[\\\\/]dist[\\\\/].*\\.js$/ }, async ({ path }) => ({
      contents: (await Bun.file(path).text()).replaceAll('globalThis.Bun.version', '"1.0.0"'),
      loader: 'js',
    }));
  },
});
`;

/** `strata` under a Bun older than the engines minimum prints the refusal and nothing else. */
async function olderBunProblems(directory: string, bunRange: string): Promise<string[]> {
	await writeFile(join(directory, 'older-bun.js'), OLDER_BUN);

	const child = Bun.spawnSync(
		[
			process.execPath,
			'--preload',
			'./older-bun.js',
			'node_modules/@getstrata/framework/dist/cli/cli.js',
		],
		{ cwd: directory },
	);

	const expected = `${outdatedBunMessage(PACKAGE, bunRange, '1.0.0')}\n`;

	const output = `${child.stdout}${child.stderr}`;

	return child.exitCode === 1 && output === expected
		? []
		: [`strata under an older Bun exits ${child.exitCode} with:\n${output}`];
}

/** Every public import specifier of a package, in export-map order. */
export function exportSpecifiers(manifest: Pick<Manifest, 'name' | 'exports'>): string[] {
	return Object.keys(manifest.exports ?? {}).map((key) => `${manifest.name}/${key.slice(2)}`);
}

const BARE =
	/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"\n.#/$][^'"\n]*)\1/g;

/** Bare package specifiers a built file imports, outside comment lines. */
export function bareImports(source: string): string[] {
	return source
		.split('\n')
		.filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
		.flatMap((line) => [...line.matchAll(BARE)].map((match) => match[2] ?? ''));
}

/** The package name of a bare specifier (`@scope/name/sub` -> `@scope/name`). */
export function packageOf(specifier: string): string {
	const parts = specifier.split('/');

	return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

const transpiler = new Bun.Transpiler({ loader: 'ts' });

/** Problems with one file's bare imports against its package's declared dependencies. */
export function undeclaredImports(
	manifest: Pick<Manifest, 'name' | 'dependencies' | 'peerDependencies'>,
	source: string,
	/** Published code, not declarations, whose imports a parser can tell from text. */
	code = false,
): string[] {
	const declared = new Set([
		manifest.name,
		...Object.keys(manifest.dependencies ?? {}),
		...Object.keys(manifest.peerDependencies ?? {}),
	]);

	const builtins = new Set([
		...builtinModules,
		'bun',
		'bun:test',
		'bun:sqlite',
		'bun:ffi',
		'bun:jsc',
		// Internal to Bun; a source can name it in text that is not an import.
		'bun:wrap',
	]);

	// Generated code and messages write package names without importing them.
	const imported = new Set(
		code ? transpiler.scanImports(source.replace(/^#!.*/, '')).map(({ path }) => path) : [],
	);

	return bareImports(source)
		.filter((specifier) => !builtins.has(specifier) && !specifier.startsWith('node:'))
		.filter((specifier) => !declared.has(packageOf(specifier)))
		.filter((specifier) => !code || imported.has(specifier))
		.map((specifier) => `${specifier} (not a dependency or peer of ${manifest.name})`);
}

/** Guides whose TypeScript samples are complete enough to compile as they stand. */
export const DOCS_SAMPLE_FILES = [
	'docs/RUNTIME-METRICS.md',
	'docs/application-providers.md',
	'docs/AUTH.md',
	'docs/DATABASE-SESSIONS.md',
	'docs/INITIAL-ADMIN.md',
	'docs/POSTGRES-PROVISIONING.md',
] as const;

/** The application's own files that the samples import. */
const DOCS_SAMPLE_APPLICATION: Readonly<Record<string, string>> = {
	'src/app.ts': `import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({ name: 'docs' });
`,
	'src/models/Note.ts': `import { defineModel, field } from '@getstrata/framework/model';

export default class Note extends defineModel({ table: 'notes', fields: { id: field.number() } }) {}
`,
	'src/models/User.ts': `import { defineModel, field } from '@getstrata/framework/model';

export class User extends defineModel({
	table: 'users',
	fields: {
		id: field.number(),
		name: field.string(),
		email: field.string(),
		email_lookup: field.string(),
		password: field.string(),
		is_admin: field.boolean(),
		is_active: field.boolean(),
		auth_version: field.number(),
		tenant_id: field.number(),
		mfa_secret: field.nullable(field.string()),
		mfa_recovery_codes: field.nullable(field.string()),
		mfa_last_totp_step: field.nullable(field.string()),
		mfa_enabled: field.boolean(),
		session_valid_after: field.nullable(field.timestamp()),
		email_verified_at: field.nullable(field.timestamp()),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
}) {}
`,
	'src/models/Project.ts': `import { defineModel, field } from '@getstrata/framework/model';

class Membership extends defineModel({
	table: 'memberships',
	fields: { id: field.number(), project_id: field.number(), user_id: field.number(), status: field.string() },
}) {}

export class Project extends defineModel({ table: 'projects', fields: { id: field.number() } }) {
	memberships() {
		return this.hasMany(() => Membership, 'project_id');
	}
}
`,
	'src/controllers/ProjectController.ts': `export class ProjectController {
	archive() {
		return { archived: true };
	}
}
`,
};

/** Application values that the samples assume, typed as a generated application provides them. */
export const DOCS_SAMPLE_PRELUDE = `declare const environment: Readonly<Record<string, string | undefined>>;
declare const services: import('@getstrata/framework/application').ModuleServices;
`;

/** The statements of a sample that import a Strata package. */
export function strataImports(sample: string): string[] {
	return [...sample.matchAll(/^[ \t]*import\s[^;]*?from\s+'@getstrata\/[^']*';/gm)].map(
		([line]) => line,
	);
}

/** The `ts` and `typescript` fenced blocks of a Markdown document. */
export function typeScriptSamples(markdown: string): string[] {
	return [
		...markdown.matchAll(/^([ \t]*)(`{3,})(?:ts|typescript)[ \t]*\n([\s\S]*?)^\1\2[ \t]*$/gm),
	].map(([, , , body]) => body ?? '');
}

const NAMES_PROBE = `
const specifiers = JSON.parse(process.argv[1]);
const owners = new Map();
const names = {};
const failures = [];
for (const specifier of specifiers) {
  const module = await import(specifier);
  names[specifier] = Object.keys(module).sort();
  for (const [name, value] of Object.entries(module)) {
    const known = owners.get(name);
    if (known !== undefined && !Object.is(known.value, value)) failures.push(name + ' differs between ' + known.specifier + ' and ' + specifier);
    owners.set(name, { value, specifier });
  }
}
console.log(JSON.stringify({ names, failures }));
`;

/** Specifiers beside the public paths, none of which may resolve. */
const CLOSED = [
	PACKAGE,
	`${PACKAGE}/internal`,
	`${PACKAGE}/core/database/model`,
	`${PACKAGE}/cli/cli`,
	`${PACKAGE}/dist/src/application.js`,
	`${PACKAGE}/src/application`,
];

const CLOSED_PROBE = `
const open = [];
for (const specifier of JSON.parse(process.argv[1])) {
  try { await import(specifier); open.push(specifier); } catch {}
}
console.log(JSON.stringify(open));
`;

const NODE_PROBE = `
const [specifiers, expected] = JSON.parse(process.argv[1]);
const failures = [];
for (const specifier of specifiers) {
  try { await import(specifier); failures.push(specifier + ' imported under Node.js'); }
  catch (error) { if (!String(error && error.message).includes(expected)) failures.push(specifier + ': ' + (error && error.message)); }
}
console.log(JSON.stringify(failures));
`;

/** The last line a probe printed, or its whole output as the failure. */
async function probe<T>(command: string[], cwd: string): Promise<T> {
	const ran = await run(command, cwd);

	if (ran.exitCode !== 0) {
		throw new Error(`Probe failed (${ran.exitCode}):\n${ran.output}`);
	}

	return JSON.parse(ran.output.trim().split('\n').at(-1) ?? '') as T;
}

async function pack(packageDirectory: string, destination: string): Promise<string> {
	const packed = await run(
		['npm', 'pack', '--silent', '--pack-destination', destination],
		packageDirectory,
	);

	const file = packed.output.trim().split('\n').filter(Boolean).at(-1);

	if (packed.exitCode !== 0 || !file) {
		throw new Error(`npm pack failed for ${packageDirectory}:\n${packed.output}`);
	}

	return join(destination, file);
}

/** Every file of the tarball imports only what its manifest declares. */
async function importProblems(tarball: string, directory: string): Promise<string[]> {
	await mkdir(directory, { recursive: true });
	const extracted = await run(['tar', '-xzf', tarball, '--strip-components=1'], directory);

	if (extracted.exitCode !== 0) {
		throw new Error(`Could not read ${tarball}:\n${extracted.output}`);
	}

	const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as Manifest;

	const problems: string[] = [];

	let scanned = 0;

	for await (const path of new Bun.Glob('**/*.{js,ts}').scan(directory)) {
		scanned += 1;
		const source = await readFile(join(directory, path), 'utf8');

		const code = !path.endsWith('.d.ts');

		problems.push(
			...undeclaredImports(manifest, source, code).map(
				(problem) => `${manifest.name}/${path} imports ${problem}`,
			),
		);

		// A specifier of the repository's own import map resolves nowhere once published.
		for (const [, specifier = ''] of source.matchAll(
			/(?:\bfrom\s*|\bimport\s*\(\s*)['"](#[^'"\n]+)['"]/g,
		)) {
			if (!manifest.imports?.[specifier]) {
				problems.push(`${manifest.name}/${path} names ${specifier}, which it does not map`);
			}
		}
	}

	return scanned > 0 ? problems : [`${manifest.name} publishes no code`];
}

const APPLICATION_ROUTES = `import { defineRoutes, get, type Context } from '@getstrata/framework/routes';

const routes = defineRoutes({ link: get('/links/:id', () => null) });

declare module '@getstrata/framework/routes' {
	interface RouteRegistry {
		web: typeof routes;
	}
}

export function links({ url }: Context) {
	// @ts-expect-error No route has this name.
	url('missing');

	return url('link', { id: 1 });
}
`;

const APPLICATION_FILES: Readonly<Record<string, string>> = {
	'src/app.ts': `import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({ name: 'packed', frontend: 'react' });
`,
	'resources/js/pages/counter.tsx': `import { useForm } from '@getstrata/framework/react';

export const hydrate = true;

export default function Counter() {
	return <p>{String(useForm({}).processing)}</p>;
}
`,
};

/** `strata build` writes the script of a hydrating page, and another framework version outdates it. */
async function pageBuildProblems(directory: string, framework: string): Promise<string[]> {
	const build = async () => {
		const built = await run(['bun', 'node_modules/.bin/strata', 'build'], directory);

		if (built.exitCode !== 0) {
			throw new Error(`strata build failed:\n${built.output}`);
		}

		return JSON.parse(await readFile(join(directory, 'dist/pages/manifest.json'), 'utf8')) as {
			hash: string;
			pages: Record<string, { script: string }>;
		};
	};

	const first = await build();

	const script = first.pages.counter?.script;

	if (!script || !(await Bun.file(join(directory, 'dist/pages', script)).exists())) {
		return ['strata build wrote no script for the hydrating page.'];
	}

	const manifest = join(framework, 'package.json');

	const released = await readFile(manifest, 'utf8');

	// A new file, not a rewrite: an install may share its files with the package cache.
	await rm(manifest);
	await writeFile(manifest, released.replace(/("version": ")[^"]+/, '$199.0.0'));

	const second = await build();

	await rm(manifest);
	await writeFile(manifest, released);

	return first.hash === second.hash
		? ['A page build does not change with the framework version.']
		: [];
}

/** The names each framework path lists, read from its published declarations. */
async function listedNames(installed: string, specifiers: readonly string[]) {
	const listed = new Map<string, Set<string>>();

	for (const specifier of specifiers) {
		const path = specifier.slice('@getstrata/framework/'.length);

		const source = await readFile(join(installed, TYPES, `${path}.d.ts`), 'utf8');

		const names = [...source.matchAll(/\{([^}]*)\}/g)].flatMap(([, group]) =>
			(group ?? '').split(',').map((name) => name.trim()),
		);

		listed.set(specifier, new Set(names.filter(Boolean)));
	}

	return listed;
}

/**
 * The guides' samples against an installed application that lists the framework alone: the
 * complete guides compile as they stand, and every other sample's imports resolve.
 */
async function docsSampleProblems(directory: string, compilerOptions: object): Promise<string[]> {
	const root = join(directory, 'docs-app');

	const problems: string[] = [];

	const files: string[] = [];

	const write = async (file: string, source: string) => {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await writeFile(join(root, file), source);
	};

	for (const [file, source] of Object.entries(DOCS_SAMPLE_APPLICATION)) {
		await write(file, source);
	}

	const guides = ['README.md', ...new Bun.Glob('docs/*.md').scanSync(ROOT)];

	for (const document of guides.filter((guide) => !guide.endsWith('API-REFERENCE.md'))) {
		const blocks = typeScriptSamples(await readFile(join(ROOT, document), 'utf8'));

		const complete = DOCS_SAMPLE_FILES.some((file) => file === document);

		if (complete && blocks.length === 0) {
			problems.push(`Missing TypeScript samples in ${document}`);
		}

		for (const [index, block] of blocks.entries()) {
			const source = complete
				? `${DOCS_SAMPLE_PRELUDE}\nexport {};\n${block}`
				: `${strataImports(block).join('\n')}\nexport {};\n`;

			// A sample that reaches into `src` is a script, and compiles where one lives.
			const folder = block.includes("from '../src/") ? 'scripts' : 'src/docs';

			const file = `${folder}/${document.replace(/\W+/g, '_')}_${index + 1}.ts`;

			await write(file, source);
			files.push(file);
		}
	}

	await write(
		'tsconfig.json',
		JSON.stringify({
			// The samples import the application's files by their `.ts` names, as it does.
			compilerOptions: { ...compilerOptions, allowImportingTsExtensions: true },
			files,
		}),
	);

	const compiled = await run([join(directory, 'node_modules/.bin/tsc'), '-p', '.'], root);

	if (files.length === 0 || compiled.exitCode !== 0) {
		problems.push(`Docs samples do not compile:\n${compiled.output}`);
	} else {
		console.log(`${files.length} docs samples compile against the framework package.`);
	}

	return problems;
}

/** The public paths as the repository states them: one source file each. */
async function publicPaths(): Promise<string[]> {
	const files = await readdir(join(ROOT, 'packages/strata-framework/src'));

	return files.map((file) => file.replace(/\.ts$/, '')).sort();
}

/** What is wrong with a project that lists only the framework package, and its peers or none. */
async function applicationProblems(
	directory: string,
	linker: 'hoisted' | 'isolated',
	tarball: string,
	peers: Record<string, string>,
): Promise<string[]> {
	const problems: string[] = [];

	const complete = Object.keys(peers).length > 0;

	const write = async (file: string, source: string) => {
		await mkdir(dirname(join(directory, file)), { recursive: true });
		await writeFile(join(directory, file), source);
	};

	const types = [
		'typescript',
		'@types/bun',
		...(complete ? ['@types/react', '@types/react-dom'] : []),
	];

	await write(
		'package.json',
		JSON.stringify({
			name: 'strata-packed-application',
			private: true,
			type: 'module',
			dependencies: { [PACKAGE]: `file:${tarball}`, ...peers },
			devDependencies: Object.fromEntries(
				await Promise.all(types.map(async (name) => [name, await installedVersion(name)])),
			),
		}),
	);

	const installed = await run(['bun', 'install', '--linker', linker], directory);

	if (installed.exitCode !== 0) {
		return [`install failed:\n${installed.output}`];
	}

	const framework = await realpath(join(directory, 'node_modules', PACKAGE));

	const manifest = JSON.parse(await readFile(join(framework, 'package.json'), 'utf8')) as Manifest;

	const paths = await publicPaths();

	const published = exportSpecifiers(manifest);

	const expected = paths.map((path) => `${PACKAGE}/${path}`);

	if (published.toSorted().join() !== expected.join()) {
		return [`exports are ${published.join()}, and the sources are ${expected.join()}`];
	}

	// Only the React path needs a peer.
	const specifiers = complete ? expected : expected.filter((path) => !path.endsWith('/react'));

	for (const specifier of specifiers) {
		const alone = await run(['bun', '-e', `await import('${specifier}')`], directory);

		if (alone.exitCode !== 0) {
			problems.push(`${specifier} does not import on its own:\n${alone.output}`);
		}
	}

	for (const order of [specifiers, specifiers.toReversed()]) {
		const result = await probe<{ names: Record<string, string[]>; failures: string[] }>(
			['bun', '-e', NAMES_PROBE, JSON.stringify(order)],
			directory,
		);

		problems.push(...result.failures);

		for (const specifier of specifiers) {
			const path = specifier.slice(PACKAGE.length + 1);

			const source = await import(join(ROOT, 'packages/strata-framework/src', `${path}.ts`));

			const names = Object.keys(source).sort().join();

			if (result.names[specifier]?.join() !== names) {
				problems.push(`${specifier} exports ${result.names[specifier]}, not ${names}`);
			}
		}
	}

	const open = await probe<string[]>(
		['bun', '-e', CLOSED_PROBE, JSON.stringify(CLOSED)],
		directory,
	);

	problems.push(...open.map((specifier) => `${specifier} resolves`));

	const node = await probe<string[]>(
		[
			'node',
			'--input-type=module',
			'-e',
			NODE_PROBE,
			JSON.stringify([specifiers, unsupportedRuntimeMessage(PACKAGE, manifest.engines.bun)]),
		],
		directory,
	);

	problems.push(...node);

	problems.push(...(await olderBunProblems(directory, manifest.engines.bun)));

	const internal = internalNamesReachable(
		new Map(paths.map((path) => [`${PACKAGE}/${path}`, join(framework, TYPES, `${path}.d.ts`)])),
	);

	problems.push(...internal.map((line) => `declarations: ${line}`));

	const app = complete
		? APPLICATION_FILES
		: { 'src/app.ts': APPLICATION_FILES['src/app.ts']?.replace(", frontend: 'react'", '') ?? '' };

	for (const [file, source] of Object.entries(app)) {
		await write(file, source);
	}

	if (complete) {
		problems.push(...(await pageBuildProblems(directory, framework)));
	}

	// A command that loads src/app.ts and boots it.
	const commands = await run(['bun', 'node_modules/.bin/strata', 'event:list'], directory, {
		APP_ENV: 'test',
		DATABASE_URL: 'postgres://strata@127.0.0.1:1/unused',
	});

	if (commands.exitCode !== 0) {
		problems.push(`strata event:list failed:\n${commands.output}`);
	}

	await write(
		'src/all.ts',
		specifiers
			.map((specifier, index) => `export * as m${index} from ${JSON.stringify(specifier)};\n`)
			.join(''),
	);
	await write('src/routes.ts', APPLICATION_ROUTES);
	await write('editor/empty.ts', 'export {};\n\n');

	const base = {
		target: 'ES2022',
		strict: true,
		noEmit: true,
		types: ['bun'],
		lib: ['ES2022', 'DOM'],
		jsx: 'react-jsx',
	};

	const bundler = { ...base, module: 'ESNext', moduleResolution: 'bundler' };

	const profiles: Record<string, object> = {
		bundler: { compilerOptions: { ...bundler, skipLibCheck: false }, include: ['src'] },
		nodenext: {
			compilerOptions: {
				...base,
				module: 'NodeNext',
				moduleResolution: 'NodeNext',
				skipLibCheck: false,
			},
			include: ['src'],
		},
		strict: {
			compilerOptions: {
				...bundler,
				skipLibCheck: true,
				exactOptionalPropertyTypes: true,
				noPropertyAccessFromIndexSignature: true,
				noUncheckedIndexedAccess: true,
			},
			include: ['src'],
		},
	};

	const tsc = join(directory, 'node_modules/.bin/tsc');

	for (const [profile, config] of Object.entries(profiles)) {
		await write(`tsconfig.${profile}.json`, JSON.stringify(config));
		const compiled = await run([tsc, '-p', `tsconfig.${profile}.json`], directory);

		if (compiled.exitCode !== 0) {
			problems.push(`tsc (${profile}) failed:\n${compiled.output}`);
		}
	}

	await write(
		'tsconfig.json',
		JSON.stringify({ compilerOptions: bundler, include: ['editor', 'src'] }),
	);

	// The editor reads the export map, so it offers the React path with or without its peer.
	const listed = await listedNames(framework, expected);

	const offered = await autoImportOffers(directory, 'editor/empty.ts');

	for (const { name, moduleSpecifier } of offered) {
		if (/getstrata/.test(moduleSpecifier) && !listed.get(moduleSpecifier)?.has(name)) {
			problems.push(`auto-import offers ${name} from ${moduleSpecifier}`);
		}
	}

	const silent = specifiers.filter(
		(specifier) => !offered.some(({ moduleSpecifier }) => moduleSpecifier === specifier),
	);

	if (silent.length > 0) {
		problems.push(`auto-import offers nothing from ${silent.join(', ')}`);
	}

	if (complete && linker === 'isolated' && problems.length === 0) {
		problems.push(...(await docsSampleProblems(directory, bundler)));
	}

	return problems;
}

async function main(): Promise<void> {
	const workspace = await mkdtemp(join(tmpdir(), 'strata-packed-'));

	const failures: string[] = [];

	try {
		const tarball = await pack(join(ROOT, 'packages/strata-framework'), workspace);

		const generator = await pack(join(ROOT, 'packages/create-strata'), workspace);

		failures.push(...(await importProblems(tarball, join(workspace, 'framework'))));
		failures.push(...(await importProblems(generator, join(workspace, 'create-strata'))));

		const { peerDependencies = {} } = JSON.parse(
			await readFile(join(workspace, 'framework/package.json'), 'utf8'),
		) as Manifest;

		for (const linker of ['hoisted', 'isolated'] as const) {
			for (const [label, peers] of [
				['without optional peers', {}],
				['with optional peers', peerDependencies],
			] as const) {
				const problems = await applicationProblems(
					join(workspace, `${linker}-${Object.keys(peers).length}`),
					linker,
					tarball,
					peers,
				);

				if (problems.length > 0) {
					failures.push(`Application (${linker}, ${label}):\n${problems.join('\n')}`);
				} else {
					console.log(`An application works ${linker}, ${label}.`);
				}
			}
		}
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}

	if (failures.length > 0) {
		console.error(failures.join('\n\n'));
		process.exit(1);
	}

	console.log('Packed packages verified.');
}

if (import.meta.main) {
	await main();
}
