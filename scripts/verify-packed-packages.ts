#!/usr/bin/env bun
/**
 * Release check over the packed @getstrata/core, bootstrap and cli tarballs, installed in a
 * consumer outside the repository (the repository's path aliases would hide every defect here):
 *
 * 1. Declarations: `tsc --skipLibCheck false` over an import of every export subpath, under
 *    `moduleResolution` bundler and nodenext. A declaration that names a monorepo path, an
 *    undeclared package or an extensionless relative file fails here instead of turning into
 *    `any` in applications. A third pass compiles with common strict flags and `skipLibCheck`
 *    to prove no package ships source that the application compiler must check.
 * 2. Identity: under Bun, every exported class, service token, symbol, function and object has
 *    one identity across every subpath of every package. Two values under one export name mean
 *    a module was bundled twice, so a token registered through one path is not found through
 *    another and `instanceof` fails across them.
 * 3. Dependencies: every bare import in published `.js` and `.d.ts` files is the package itself,
 *    a declared dependency or peer, a Bun or Node builtin, or a public subpath of a peer.
 * 4. Runtime: under Node.js every entry fails with the package's "requires Bun" message.
 * 5. Docs samples: the TypeScript blocks of the guides in DOCS_SAMPLE_FILES compile against the
 *    installed packages, with the application names they assume declared in DOCS_SAMPLE_PRELUDE.
 *
 * Run after `bun run build:packages`: bun scripts/verify-packed-packages.ts
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { unsupportedRuntimeMessage } from './runtime-guard';

const ROOT = join(import.meta.dir, '..');

const PACKAGES = ['strata-core', 'strata-bootstrap', 'strata-cli'] as const;

interface Manifest {
	name: string;
	version: string;
	exports: Record<string, Record<string, string>>;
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

/** Every public import specifier of a package, in export-map order. */
export function exportSpecifiers(manifest: Pick<Manifest, 'name' | 'exports'>): string[] {
	return Object.keys(manifest.exports).map((key) =>
		key === '.' ? manifest.name : `${manifest.name}/${key.slice(2)}`,
	);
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

/** Problems with one file's bare imports against its package's declared dependencies. */
export function undeclaredImports(
	manifest: Pick<Manifest, 'name' | 'dependencies' | 'peerDependencies'>,
	source: string,
	peerExports: ReadonlyMap<string, ReadonlySet<string>>,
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

	const problems: string[] = [];

	for (const specifier of bareImports(source)) {
		if (builtins.has(specifier) || specifier.startsWith('node:')) {
			continue;
		}

		const name = packageOf(specifier);

		if (!declared.has(name)) {
			problems.push(`${specifier} (not a dependency or peer of ${manifest.name})`);
			continue;
		}

		const subpaths = peerExports.get(name);

		if (subpaths && !subpaths.has(specifier)) {
			problems.push(`${specifier} (not an export of ${name})`);
		}
	}

	return problems;
}

/**
 * Export names that two packages define on purpose with different values. Each entry names the
 * specifiers that own a distinct value; any other duplicate is a module bundled twice.
 */
/** Guides whose TypeScript samples are complete enough to compile against the packages. */
export const DOCS_SAMPLE_FILES = [
	'docs/RUNTIME-METRICS.md',
	'docs/application-providers.md',
	'docs/AUTH.md',
] as const;

/** The application's own files that the samples import. */
const DOCS_SAMPLE_APPLICATION: Readonly<Record<string, string>> = {
	'src/models/User.ts': `import { defineModel, field } from '@getstrata/core/database/model';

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
	'src/models/Project.ts': `import { defineModel, field } from '@getstrata/core/database/model';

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
export const DOCS_SAMPLE_PRELUDE = `import {
	type BootstrapOptions,
	type BootstrappedApp,
	type HttpBootstrappedApp,
	serveApplication,
} from '@getstrata/bootstrap/application';
import type { DatabaseSession } from '@getstrata/core/database/session';

declare const environment: Readonly<Record<string, string | undefined>>;
declare const database: DatabaseSession;
declare const appContext: BootstrappedApp['context'];
declare function bootstrapApp(options?: BootstrapOptions): Promise<BootstrappedApp>;
declare function createAppServer(options?: Omit<BootstrapOptions, 'mode'>): Promise<HttpBootstrappedApp>;
`;

/** The `ts` and `typescript` fenced blocks of a Markdown document. */
export function typeScriptSamples(markdown: string): string[] {
	return [
		...markdown.matchAll(/^([ \t]*)(`{3,})(?:ts|typescript)[ \t]*\n([\s\S]*?)^\1\2[ \t]*$/gm),
	].map(([, , , body]) => body ?? '');
}

const IDENTITY_PROBE = `
const specifiers = JSON.parse(process.argv[1]);
const owners = new Map();
const failures = [];
for (const specifier of specifiers) {
  let module;
  try { module = await import(specifier); } catch (error) { failures.push(specifier + ' failed to import: ' + (error && error.message)); continue; }
  for (const [name, value] of Object.entries(module)) {
    if (name === 'bindExecutionServices' || name === 'markFrameworkAuthority' ||
        (name === 'compileHandlerDependencies' && specifier !== '@getstrata/core/contracts/executionOwnership')) {
      failures.push(specifier + ' unexpectedly exposes ' + name);
    }
    if (name === 'default') continue;
    if (value === null || (typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'symbol')) continue;
    const identities = owners.get(name) ?? new Map();
    owners.set(name, identities);
    const users = identities.get(value) ?? [];
    users.push(specifier);
    identities.set(value, users);
  }
}
let checked = 0;
for (const [name, identities] of owners) {
  checked += 1;
  if (identities.size > 1) failures.push(name + ' has ' + identities.size + ' identities: ' + [...identities.values()].map((users) => users.join(', ')).join(' | '));
}
console.log(JSON.stringify({ checked, failures }));
`;

// A shared function name alone cannot prove the packaged listener sees the execution's WeakMap.
const HANDLER_PROBE = `
import assert from 'node:assert/strict';
import { defineModelListener } from '@getstrata/bootstrap/discoverListeners';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import { aliasService, service } from '@getstrata/core/contracts/services';
import { defineModel, field } from '@getstrata/core/database/model';
import { createApplication } from '@getstrata/core/runtime/application';

class Invoice extends defineModel({ table: 'invoices', fields: { id: field.number() } }) {}
const token = createServiceToken('invoice.service');
const alias = createServiceToken('invoice.alias');
const observed = [];
const listener = defineModelListener(Invoice, 'created', {
  dependencies: { invoice: alias },
  handle(_row, _context, { invoice }) { observed.push(invoice); },
});
const forbidden = defineModelListener(Invoice, 'updated', {
  dependencies: { ownership: CORE_EXECUTION_OWNERSHIP_TOKEN },
  handle() { assert.fail('Framework authority reached the listener'); },
});
const owner = createApplication({
  providers: [],
  services: [
    service(token, { lifetime: 'execution', dependencies: [], create: () => ({}) }),
    aliasService(alias, token),
    ...listener.services,
    ...forbidden.services,
  ],
});
await owner.start();
try {
  for (const id of [1, 2]) {
    await owner.run(async (scope) => {
      const notify = scope.resolve(listener.services[0].token);
      await notify({ id }, { execution: scope.context });
      assert.equal(observed[id - 1], scope.resolve(token));
      const notifyForbidden = scope.resolve(forbidden.services[0].token);
      await assert.rejects(async () => notifyForbidden({ id }, { execution: scope.context }), /framework capability/);
    });
  }
  assert.notEqual(observed[0], observed[1]);
} finally {
  await owner.stop();
}
`;

const NODE_PROBE = `
const cases = JSON.parse(process.argv[1]);
const failures = [];
for (const [specifier, expected] of cases) {
  try { await import(specifier); failures.push(specifier + ' imported under Node.js'); }
  catch (error) { const message = String(error && error.message); if (!message.startsWith('@getstrata/') || !message.includes(expected)) failures.push(specifier + ': ' + (error && error.message)); }
}
console.log(JSON.stringify({ checked: cases.length, failures }));
`;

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

async function main(): Promise<void> {
	const workspace = await mkdtemp(join(tmpdir(), 'strata-packed-'));

	const failures: string[] = [];

	try {
		const manifests: Manifest[] = [];

		const tarballs: Record<string, string> = {};

		for (const directory of PACKAGES) {
			const file = await pack(join(ROOT, 'packages', directory), workspace);

			const extracted = await run(['tar', '-xOzf', file, 'package/package.json'], workspace);

			if (extracted.exitCode !== 0) {
				throw new Error(`Could not read ${file}:\n${extracted.output}`);
			}

			const manifest = JSON.parse(extracted.output) as Manifest;

			manifests.push(manifest);
			tarballs[manifest.name] = `file:${file}`;
		}

		const consumer = join(workspace, 'consumer');

		await mkdir(join(consumer, 'src'), { recursive: true });

		const optionalPeers = Object.fromEntries(
			manifests.flatMap((manifest) =>
				Object.entries(manifest.peerDependencies ?? {}).filter(
					([name]) => !name.startsWith('@getstrata/'),
				),
			),
		);

		await writeFile(
			join(consumer, 'package.json'),
			JSON.stringify(
				{
					name: 'strata-packed-consumer',
					private: true,
					type: 'module',
					dependencies: { ...tarballs, ...optionalPeers },
					devDependencies: {
						typescript: await installedVersion('typescript'),
						'@types/bun': await installedVersion('@types/bun'),
					},
				},
				null,
				2,
			),
		);

		const installed = await run(['bun', 'install'], consumer);

		if (installed.exitCode !== 0) {
			throw new Error(`Consumer install failed:\n${installed.output}`);
		}

		const specifiers = manifests.flatMap(exportSpecifiers);

		await writeFile(
			join(consumer, 'src/all.ts'),
			`${specifiers.map((specifier, index) => `import * as m${index} from ${JSON.stringify(specifier)};`).join('\n')}\nexport const modules = [${specifiers.map((_, index) => `m${index}`).join(', ')}];\n`,
		);

		// An application may export request types from its own package. Typechecking
		// alone misses private names or anonymous implementation classes leaking into .d.ts.
		await writeFile(
			join(consumer, 'src/requests.ts'),
			`
import { FormRequest } from '@getstrata/core/http';
import { arrayRule, integerRule, objectRule, required, stringRule } from '@getstrata/core/validation';

export const Edit = FormRequest.rules({ sku: [required(), stringRule()] });
export class Checkout extends FormRequest.rules({
  lines: [required(), arrayRule(objectRule({ quantity: [required(), integerRule()] }))],
}) {}
`,
		);
		const compilerOptions = {
			target: 'ES2022',
			strict: true,
			noEmit: true,
			types: ['bun'],
			lib: ['ES2022', 'DOM'],
		};

		const profiles: Record<string, Record<string, unknown>> = {
			'request-declarations': {
				...compilerOptions,
				noEmit: false,
				declaration: true,
				emitDeclarationOnly: true,
				rootDir: 'src',
				outDir: 'declarations',
				module: 'ESNext',
				moduleResolution: 'bundler',
				skipLibCheck: true,
			},
			bundler: {
				...compilerOptions,
				module: 'ESNext',
				moduleResolution: 'bundler',
				skipLibCheck: false,
			},
			nodenext: {
				...compilerOptions,
				module: 'NodeNext',
				moduleResolution: 'NodeNext',
				skipLibCheck: false,
			},
			'strict-application': {
				...compilerOptions,
				module: 'ESNext',
				moduleResolution: 'bundler',
				skipLibCheck: true,
				exactOptionalPropertyTypes: true,
				noPropertyAccessFromIndexSignature: true,
				noUncheckedIndexedAccess: true,
			},
		};

		for (const [profile, options] of Object.entries(profiles)) {
			const config = join(consumer, `tsconfig.${profile}.json`);

			const declarations = profile === 'request-declarations';

			const files = [declarations ? 'src/requests.ts' : 'src/all.ts'];

			await writeFile(config, JSON.stringify({ compilerOptions: options, files }));
			const compiled = await run([join(consumer, 'node_modules/.bin/tsc'), '-p', config], consumer);

			if (compiled.exitCode !== 0) {
				failures.push(`tsc (${profile}) failed:\n${compiled.output}`);
			} else if (declarations) {
				const emitted = await Bun.file(join(consumer, 'declarations/requests.d.ts')).text();

				if (!emitted.includes('class Checkout') || !emitted.includes('const Edit')) {
					failures.push('The consumer did not export both FormRequest declarations.');
				} else {
					console.log('Exported FormRequest declarations compile against packed packages.');
				}
			} else {
				console.log(`Declarations compile under ${profile} for ${specifiers.length} subpaths.`);
			}
		}

		const samples: string[] = [];

		await mkdir(join(consumer, 'src/docs'), { recursive: true });

		for (const [file, source] of Object.entries(DOCS_SAMPLE_APPLICATION)) {
			await mkdir(dirname(join(consumer, file)), { recursive: true });
			await writeFile(join(consumer, file), source);
		}

		for (const document of DOCS_SAMPLE_FILES) {
			const blocks = typeScriptSamples(await readFile(join(ROOT, document), 'utf8'));

			if (blocks.length === 0) {
				failures.push(`Missing TypeScript samples in ${document}`);
			}

			for (const [index, block] of blocks.entries()) {
				const file = `src/docs/${document.replace(/\W+/g, '_')}_${index + 1}.ts`;

				await writeFile(join(consumer, file), `${DOCS_SAMPLE_PRELUDE}\nexport {};\n${block}`);
				samples.push(file);
			}
		}

		const samplesConfig = join(consumer, 'tsconfig.docs.json');

		await writeFile(
			samplesConfig,
			JSON.stringify({
				// The samples import the application's files by their `.ts` names, as it does.
				compilerOptions: { ...profiles.bundler, allowImportingTsExtensions: true },
				files: samples,
			}),
		);
		const samplesCompiled = await run(
			[join(consumer, 'node_modules/.bin/tsc'), '-p', samplesConfig],
			consumer,
		);

		if (samples.length === 0 || samplesCompiled.exitCode !== 0) {
			failures.push(
				`Docs samples (${DOCS_SAMPLE_FILES.join(', ')}) do not compile against the packages:\n${samplesCompiled.output}`,
			);
		} else {
			console.log(`${samples.length} docs samples compile against the packages.`);
		}

		const identity = await run(['bun', '-e', IDENTITY_PROBE, JSON.stringify(specifiers)], consumer);

		const identityResult = JSON.parse(identity.output.trim().split('\n').at(-1) ?? '{}') as {
			checked?: number;
			failures?: string[];
		};

		if (identity.exitCode !== 0 || !identityResult.failures) {
			failures.push(`Identity probe failed:\n${identity.output}`);
		} else if (identityResult.failures.length > 0) {
			failures.push(
				`Runtime export or identity violations:\n${identityResult.failures.map((line) => `- ${line}`).join('\n')}`,
			);
		} else {
			console.log(`Runtime identities OK (${identityResult.checked} exported names).`);
		}

		const handler = await run(['bun', '-e', HANDLER_PROBE], consumer);

		if (handler.exitCode !== 0) {
			failures.push(`Packed handler services failed:\n${handler.output}`);
		} else {
			console.log('Bootstrap listeners share Core execution services across packed entries.');
		}

		const peerExports = new Map(
			manifests.map((manifest) => [manifest.name, new Set(exportSpecifiers(manifest))]),
		);

		let scanned = 0;

		for (const manifest of manifests) {
			const installedPackage = join(consumer, 'node_modules', manifest.name);

			for await (const path of new Bun.Glob('**/*.{js,ts}').scan(installedPackage)) {
				if (path.startsWith('node_modules/')) {
					continue;
				}

				scanned += 1;

				for (const problem of undeclaredImports(
					manifest,
					await readFile(join(installedPackage, path), 'utf8'),
					peerExports,
				)) {
					failures.push(`${manifest.name}/${path} imports ${problem}`);
				}
			}
		}

		console.log(`Checked bare imports in ${scanned} published files.`);

		const node = await run(
			[
				'node',
				'--input-type=module',
				'-e',
				NODE_PROBE,
				JSON.stringify(
					manifests.flatMap((manifest) =>
						exportSpecifiers(manifest).map((specifier) => [
							specifier,
							// A subpath fails with the first Strata package it loads, often core.
							unsupportedRuntimeMessage('', manifest.engines.bun).trim(),
						]),
					),
				),
			],
			consumer,
		);

		const nodeResult = JSON.parse(node.output.trim().split('\n').at(-1) ?? '{}') as {
			checked?: number;
			failures?: string[];
		};

		if (!nodeResult.failures) {
			failures.push(`Node.js probe failed:\n${node.output}`);
		} else if (nodeResult.failures.length > 0) {
			failures.push(
				`Entries without the "requires Bun" error under Node.js:\n${nodeResult.failures.map((line) => `- ${line}`).join('\n')}`,
			);
		} else {
			console.log(`Node.js imports fail clearly for ${nodeResult.checked} entries.`);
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
