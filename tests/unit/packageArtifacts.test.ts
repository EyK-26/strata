import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sampleTrees, typeScriptSamples } from '../../scripts/docs-samples.ts';
import {
	rewriteDeclarationSource,
	rewriteDeclarationTree,
} from '../../scripts/rewrite-declaration-specifiers.ts';
import {
	bunMinimum,
	outdatedBunMessage,
	runtimeExitBanner,
	runtimeGuardBanner,
	unsupportedRuntimeMessage,
} from '../../scripts/runtime-guard.ts';
import {
	bareImports,
	exportSpecifiers,
	packageOf,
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

describe('runtime guard', () => {
	test('names the package and the Bun range', () => {
		expect(unsupportedRuntimeMessage('@getstrata/framework', '>=1.5.0')).toBe(
			'@getstrata/framework requires Bun >= 1.5.0. It does not run on Node.js or other runtimes; run it with bun.',
		);
	});

	test('the banner throws outside Bun', () => {
		const banner = runtimeGuardBanner('@getstrata/framework', '>=1.5.0');

		expect(() => new Function(banner)()).not.toThrow();
		// A foreign runtime: the banner sees a global object without Bun.
		expect(() => new Function('globalThis', banner)({})).toThrow(
			'@getstrata/framework requires Bun >= 1.5.0',
		);
	});

	test('the banner refuses a Bun older than the minimum and accepts it and later releases', () => {
		const banner = runtimeGuardBanner('@getstrata/framework', '>=1.5.0');

		const load = (version: string) => () =>
			new Function('globalThis', banner)({ Bun: { version, semver: Bun.semver } });

		for (const older of ['1.4.5', '1.4.999', '1.5.0-canary.1', '0.9.0']) {
			expect(load(older)).toThrow(outdatedBunMessage('@getstrata/framework', '>=1.5.0', older));
		}

		for (const supported of ['1.5.0', '1.5.1', '1.6.0-canary.3+abc', '2.0.0']) {
			expect(load(supported)).not.toThrow();
		}

		expect(outdatedBunMessage('@getstrata/framework', '>=1.5.0', '1.4.5')).toBe(
			'@getstrata/framework requires Bun >= 1.5.0, but this is Bun 1.4.5. Run bun upgrade.',
		);
	});

	test('the banner needs a bare ">=" minimum', () => {
		expect(bunMinimum('>= 1.5.0')).toBe('1.5.0');
		for (const range of ['^1.5.0', '>=1.5', '>=1.5.0 <2', '1.5.0']) {
			expect(() => runtimeGuardBanner('@getstrata/framework', range)).toThrow(
				`engines.bun must be a ">=" minimum, got "${range}".`,
			);
		}
	});

	test('the command refuses with the same message, printed, and exits', () => {
		const banner = runtimeExitBanner('@getstrata/framework', '>=1.5.0');

		const printed: unknown[] = [];

		const load = (globals: object) => () =>
			new Function('globalThis', 'console', 'process', banner)(
				globals,
				{ error: (line: unknown) => printed.push(line) },
				{
					exit: (code: number) => {
						throw new Error(`exit ${code}`);
					},
				},
			);

		expect(load({ Bun: { version: '1.4.5', semver: Bun.semver } })).toThrow('exit 1');
		expect(load({})).toThrow('exit 1');
		expect(load({ Bun: { version: '1.5.0', semver: Bun.semver } })).not.toThrow();
		expect(printed).toEqual([
			outdatedBunMessage('@getstrata/framework', '>=1.5.0', '1.4.5'),
			unsupportedRuntimeMessage('@getstrata/framework', '>=1.5.0'),
		]);
	});
});

describe('packed package dependency check', () => {
	const manifest = {
		name: '@getstrata/framework',
		peerDependencies: { react: '^19.0.0' },
	};

	test('collects bare imports outside comments', () => {
		expect(
			bareImports(
				[
					'import { a } from "react/jsx-runtime";',
					"const b = await import('@simplewebauthn/server');",
					"import './side-effect.js';",
					"import x from '#cli/serveEntry';",
					' * import { c } from "commented-out";',
					`const t = \`import { m } from "\${modelImport}"\`;`,
				].join('\n'),
			),
		).toEqual(['react/jsx-runtime', '@simplewebauthn/server']);
		expect(packageOf('@scope/name/sub/path')).toBe('@scope/name');
		expect(packageOf('xml-crypto/lib')).toBe('xml-crypto');
	});

	test('undeclared packages are reported', () => {
		expect(
			undeclaredImports(
				manifest,
				[
					'import type { X } from "@simplewebauthn/server";',
					'import { y } from "react";',
					'import { join } from "node:path";',
					'import { SQL } from "bun";',
					'import { readFile } from "fs/promises";',
					'import { self } from "@getstrata/framework/http";',
				].join('\n'),
			),
		).toEqual(['@simplewebauthn/server (not a dependency or peer of @getstrata/framework)']);
	});

	test('code that only writes a package name does not import it', () => {
		const written = `const file = "import { z } from 'zod';";`;

		const imported = `import { z } from 'zod';\nz();`;

		const missing = ['zod (not a dependency or peer of @getstrata/framework)'];

		expect(undeclaredImports(manifest, written, true)).toEqual([]);
		expect(undeclaredImports(manifest, imported, true)).toEqual(missing);
		// A declaration keeps the specifiers it names.
		expect(undeclaredImports(manifest, written)).toEqual(missing);
	});

	test('every export key becomes an import specifier', () => {
		expect(exportSpecifiers({ name: '@getstrata/framework', exports: { './model': {} } })).toEqual([
			'@getstrata/framework/model',
		]);
	});
});

describe('docs samples', () => {
	const markdown = [
		'# Guide',
		'```ts',
		'// src/jobs/One.ts',
		'const first = 1;',
		'```',
		'```sh',
		'bun strata dev',
		'```',
		'````typescript',
		'const second = "```";',
		'````',
		'```tsx',
		'// src/jobs/One.ts',
		'const view = <div />;',
		'```',
		'```ts fragment',
		"import { rule } from '@getstrata/framework/validation';",
		'name: [rule.string()],',
		'```',
	].join('\n');

	test('reads TypeScript blocks with their path and whether they are fragments', () => {
		expect(
			typeScriptSamples(markdown).map(({ path, extension, fragment }) => [
				path,
				extension,
				fragment,
			]),
		).toEqual([
			['src/jobs/One.ts', 'ts', false],
			[undefined, 'ts', false],
			['src/jobs/One.ts', 'tsx', false],
			[undefined, 'ts', true],
		]);
	});

	test('gives a repeated path its own tree and keeps only the imports of a fragment', () => {
		const trees = sampleTrees('guide', typeScriptSamples(markdown));

		expect(trees.map((tree) => [...tree.keys()])).toEqual([
			['src/jobs/One.ts', 'src/docs/guide_2.ts'],
			['src/jobs/One.ts', 'src/docs/guide_2.ts', 'src/docs/guide_4.ts'],
		]);
		expect(trees[1]?.get('src/docs/guide_4.ts')).toBe(
			"import { rule } from '@getstrata/framework/validation';\nexport {};\n",
		);
	});
});
