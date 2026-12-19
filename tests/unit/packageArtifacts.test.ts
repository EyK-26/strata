import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { outdatedBunRefusal } from '../../packages/strata-cli/src/bunVersion.ts';
import { assertBootstrapImport, bootstrapSourceFor } from '../../scripts/build-bootstrap.ts';
import {
	rewriteDeclarationSource,
	rewriteDeclarationTree,
} from '../../scripts/rewrite-declaration-specifiers.ts';
import {
	bunMinimum,
	outdatedBunMessage,
	runtimeGuardBanner,
	unsupportedRuntimeMessage,
} from '../../scripts/runtime-guard.ts';
import {
	bareImports,
	DISTINCT_EXPORTS,
	exportSpecifiers,
	packageOf,
	typeScriptSamples,
	undeclaredImports,
} from '../../scripts/verify-packed-packages.ts';

let dist = '';

beforeAll(async () => {
	dist = await mkdtemp(join(tmpdir(), 'strata-declarations-'));
	await mkdir(join(dist, 'core/http'), { recursive: true });
	await mkdir(join(dist, 'core/pagination'), { recursive: true });
	await writeFile(join(dist, 'core/types.d.ts'), 'export type A = 1;\n');
	await writeFile(join(dist, 'core/pagination/index.d.ts'), 'export type B = 2;\n');
	await writeFile(join(dist, 'core/http/route.d.ts'), 'export type C = 3;\n');
});

afterAll(async () => {
	await rm(dist, { recursive: true, force: true });
});

describe('declaration specifier rewriting', () => {
	test('relative specifiers get the .js extension nodenext requires', () => {
		const file = join(dist, 'core/http/route.d.ts');

		const { source, unresolved } = rewriteDeclarationSource(
			file,
			[
				"import type { A } from '../types';",
				"import type { A as T } from '../types.ts';",
				"export * from '../pagination';",
				'type X = import("../types").A;',
				"export { C } from './route.js';",
				"import { join } from 'node:path';",
				" * import { A } from '../missing';",
			].join('\n'),
		);

		expect(unresolved).toEqual([]);
		expect(source.split('\n')).toEqual([
			"import type { A } from '../types.js';",
			"import type { A as T } from '../types.js';",
			"export * from '../pagination/index.js';",
			'type X = import("../types.js").A;',
			"export { C } from './route.js';",
			"import { join } from 'node:path';",
			" * import { A } from '../missing';",
		]);
	});

	test('a specifier that leaves the package fails the build', async () => {
		const leak = join(dist, 'core/http/leak.d.ts');

		await writeFile(leak, 'export type J = import("../../../config/queue").QueueConfig;\n');

		try {
			await expect(rewriteDeclarationTree(dist)).rejects.toThrow(
				'core/http/leak.d.ts: ../../../config/queue',
			);
		} finally {
			await rm(leak);
		}

		expect(await rewriteDeclarationTree(dist)).toBe(0);
	});
});

describe('bootstrap single-graph build', () => {
	const repository = '/repo';

	const exported = new Set(['events', 'web/session']);

	test('package specifiers resolve to the one source module', () => {
		expect(bootstrapSourceFor(repository, '@getstrata/bootstrap', exported)).toBe(
			'/repo/src/bootstrap/public-api.ts',
		);
		expect(bootstrapSourceFor(repository, '@getstrata/bootstrap/events', exported)).toBe(
			'/repo/src/bootstrap/events.ts',
		);
		expect(bootstrapSourceFor(repository, '@getstrata/bootstrap/web/session', exported)).toBe(
			'/repo/src/bootstrap/web/session.ts',
		);
		expect(bootstrapSourceFor(repository, '#strata-http-route', exported)).toBe(
			'/repo/src/bootstrap/ownedHttpRoute.ts',
		);
		expect(bootstrapSourceFor(repository, '#strata-job-discovery', exported)).toBe(
			'/repo/src/bootstrap/jobDiscoveryState.ts',
		);
		expect(bootstrapSourceFor(repository, '@getstrata/core/mail/mailer', exported)).toBeUndefined();
		expect(() => bootstrapSourceFor(repository, '@getstrata/bootstrap/secret', exported)).toThrow(
			'unexported bootstrap subpath',
		);
	});

	test('bootstrap never inlines core or application sources by relative path', () => {
		expect(() =>
			assertBootstrapImport(
				repository,
				'/repo/src/bootstrap/application.ts',
				'/repo/src/core/runtime/executionContext',
			),
		).toThrow('src/bootstrap/application.ts imports src/core/runtime/executionContext');
		expect(() =>
			assertBootstrapImport(
				repository,
				'/repo/src/bootstrap/httpResponsePolicy.ts',
				'/repo/src/config/queue',
			),
		).toThrow('public @getstrata/core subpath');
		expect(() =>
			assertBootstrapImport(
				repository,
				'/repo/src/bootstrap/httpResponsePolicy.ts',
				'/repo/src/bootstrap/application/config',
			),
		).not.toThrow();
		expect(() =>
			assertBootstrapImport(repository, '/tmp/staging/index.ts', '/tmp/staging/other'),
		).not.toThrow();
	});
});

describe('runtime guard', () => {
	test('names the package and the Bun range', () => {
		expect(unsupportedRuntimeMessage('@getstrata/core', '>=1.5.0')).toBe(
			'@getstrata/core requires Bun >= 1.5.0. It does not run on Node.js or other runtimes; run it with bun.',
		);
	});

	test('the banner throws outside Bun', () => {
		const banner = runtimeGuardBanner('@getstrata/core', '>=1.5.0');

		expect(() => new Function(banner)()).not.toThrow();
		// A foreign runtime: the banner sees a global object without Bun.
		expect(() => new Function('globalThis', banner)({})).toThrow(
			'@getstrata/core requires Bun >= 1.5.0',
		);
	});

	test('the banner refuses a Bun older than the minimum and accepts it and later releases', () => {
		const banner = runtimeGuardBanner('@getstrata/core', '>=1.5.0');

		const load = (version: string) => () =>
			new Function('globalThis', banner)({ Bun: { version, semver: Bun.semver } });

		for (const older of ['1.4.5', '1.4.999', '1.5.0-canary.1', '0.9.0']) {
			expect(load(older)).toThrow(outdatedBunMessage('@getstrata/core', '>=1.5.0', older));
		}

		for (const supported of ['1.5.0', '1.5.1', '1.6.0-canary.3+abc', '2.0.0']) {
			expect(load(supported)).not.toThrow();
		}

		expect(outdatedBunMessage('@getstrata/core', '>=1.5.0', '1.4.5')).toBe(
			'@getstrata/core requires Bun >= 1.5.0, but this is Bun 1.4.5. Run bun upgrade.',
		);
	});

	test('the banner needs a bare ">=" minimum', () => {
		expect(bunMinimum('>= 1.5.0')).toBe('1.5.0');
		for (const range of ['^1.5.0', '>=1.5', '>=1.5.0 <2', '1.5.0']) {
			expect(() => runtimeGuardBanner('@getstrata/core', range)).toThrow(
				`engines.bun must be a ">=" minimum, got "${range}".`,
			);
		}
	});

	test("the CLI refuses a Bun older than its engines minimum with the packages' message", async () => {
		const manifest = await Bun.file(
			join(import.meta.dir, '../../packages/strata-cli/package.json'),
		).json();

		for (const older of ['1.4.5', '1.5.0-canary.1']) {
			expect(outdatedBunRefusal(older)).toBe(
				outdatedBunMessage(manifest.name, manifest.engines.bun, older),
			);
		}

		for (const supported of [bunMinimum(manifest.engines.bun), '1.6.0-canary.3', Bun.version]) {
			expect(outdatedBunRefusal(supported)).toBeUndefined();
		}

		expect(outdatedBunRefusal('1.5.9', '>=1.6.0')).toBe(
			'@getstrata/cli requires Bun >= 1.6.0, but this is Bun 1.5.9. Run bun upgrade.',
		);
	});

	test('the CLI stub carries the same message as the engines range', async () => {
		const manifest = await Bun.file(
			join(import.meta.dir, '../../packages/strata-cli/package.json'),
		).json();

		const stub = await Bun.file(
			join(import.meta.dir, '../../packages/strata-cli/unsupported-runtime.js'),
		).text();

		expect(stub).toContain(
			JSON.stringify(unsupportedRuntimeMessage(manifest.name, manifest.engines.bun)).slice(1, -1),
		);

		for (const entry of Object.values<Record<string, string>>(manifest.exports)) {
			expect(Object.keys(entry)).toEqual(['types', 'bun', 'default']);
			expect(entry.default).toBe('./unsupported-runtime.js');
		}

		await expect(import('../../packages/strata-cli/unsupported-runtime.js')).rejects.toThrow(
			unsupportedRuntimeMessage(manifest.name, manifest.engines.bun),
		);
	});
});

describe('packed package dependency check', () => {
	const peers = new Map([
		['@getstrata/core', new Set(['@getstrata/core', '@getstrata/core/mail/mailer'])],
	]);

	test('collects bare imports outside comments', () => {
		expect(
			bareImports(
				[
					'import { a } from "@getstrata/core/mail/mailer";',
					"const b = await import('@simplewebauthn/server');",
					"import './side-effect.js';",
					"import x from '#strata-http-route';",
					' * import { c } from "commented-out";',
					`const t = \`import { m } from "\${modelImport}"\`;`,
				].join('\n'),
			),
		).toEqual(['@getstrata/core/mail/mailer', '@simplewebauthn/server']);
		expect(packageOf('@scope/name/sub/path')).toBe('@scope/name');
		expect(packageOf('xml-crypto/lib')).toBe('xml-crypto');
	});

	test('undeclared packages and unexported peer subpaths are reported', () => {
		const manifest = {
			name: '@getstrata/bootstrap',
			peerDependencies: { '@getstrata/core': '^7.0.0' },
		};

		expect(
			undeclaredImports(
				manifest,
				[
					'import type { X } from "@simplewebauthn/server";',
					'import { y } from "@getstrata/core/mail/mailer";',
					'import { z } from "@getstrata/core/auth/jwt";',
					'import { join } from "node:path";',
					'import { SQL } from "bun";',
					'import { readFile } from "fs/promises";',
					'import { self } from "@getstrata/bootstrap/routePlan";',
				].join('\n'),
				peers,
			),
		).toEqual([
			'@simplewebauthn/server (not a dependency or peer of @getstrata/bootstrap)',
			'@getstrata/core/auth/jwt (not an export of @getstrata/core)',
		]);
	});

	test('every export key becomes an import specifier', () => {
		expect(
			exportSpecifiers({ name: '@getstrata/cli', exports: { '.': {}, './initialAdmin': {} } }),
		).toEqual(['@getstrata/cli', '@getstrata/cli/initialAdmin']);
		expect(Object.keys(DISTINCT_EXPORTS)).toEqual(['parseFormBody']);
	});
});

describe('docs sample extraction', () => {
	test('compiles only TypeScript blocks, whole and in order', () => {
		const markdown = [
			'# Guide',
			'```ts',
			'const first = 1;',
			'```',
			'```sh',
			'bun strata dev',
			'```',
			'````typescript',
			'const second = "```";',
			'````',
			'```tsx',
			'const view = <div />;',
			'```',
		].join('\n');

		expect(typeScriptSamples(markdown)).toEqual(['const first = 1;\n', 'const second = "```";\n']);
	});
});
