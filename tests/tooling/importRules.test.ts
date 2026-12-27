import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
	BOOTSTRAP_DIRECTION,
	checkImportRules,
	CLI_DIRECTION,
	CORE_DIRECTION,
	formatViolation,
	FRAMEWORK_INTERNALS,
	GENERATED_APP_RULES,
	GENERATED_APP_SCOPES,
	GENERATOR_DIRECTION,
	importCycle,
	type ImportScope,
	moduleImports,
	ORM_INTERNALS,
	OUTSIDE_APPLICATION,
	PUBLIC_DIRECTION,
	REPOSITORY_SCOPES,
} from '../../scripts/import-rules';

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tree(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'strata-import-rules-'));

	roots.push(root);
	for (const [file, source] of Object.entries(files)) {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await writeFile(join(root, file), source);
	}

	return root;
}

const paths = (source: string, file = 'module.ts') =>
	moduleImports(source, file).map(({ path, kind }) => `${kind} ${path}`);

describe('moduleImports', () => {
	test('reports executable edges, dynamic import and require included', () => {
		expect(
			paths(`import value from 'value';
import 'side-effect';
export { named } from 'reexport';
export * from 'star';
const lazy = await import('dynamic');
const loaded = require('required');
void [value, lazy, loaded];
`),
		).toEqual([
			'import-statement value',
			'import-statement side-effect',
			'import-statement reexport',
			'import-statement star',
			'dynamic-import dynamic',
			'require-call required',
		]);
	});

	test('reports type-only edges that TypeScript erases', () => {
		expect(
			paths(`import type Default from 'type-default';
import type { Named } from 'type-named';
import { type Inline } from 'type-inline';
export type { Exported } from 'type-export';
type Query = import('type-query').Query;
export type { Default, Named, Inline, Query };
`),
		).toEqual([
			'type-import type-default',
			'type-import type-named',
			'type-import type-inline',
			'type-import type-export',
			'type-import type-query',
		]);
	});

	test('ignores comments, strings, template literals and property names', () => {
		expect(
			paths(`// import a from 'comment';
/* export * from 'block-comment'; */
const text = "import b from 'string'";
const template = \`import c from 'template' \${\`import('nested')\`} export * from 'tail'\`;
const meta = import.meta.url;
const range = Array.from('not-a-module');
export const value = { from: 'property' };
export function copy(from: string) { return from; }
void [text, template, meta, range];
`),
		).toEqual([]);
	});

	test('parses .tsx with JSX text', () => {
		expect(
			paths(
				`import type { Props } from '@getstrata/framework';
const Page = async (props: Props) => {
	const { view } = await import('@getstrata/framework/http');
	return <p>Don't import('jsx-text') here: {view}</p>;
};
export default Page;
`,
				'Page.tsx',
			).filter((edge) => edge.includes('@getstrata')),
		).toEqual(['dynamic-import @getstrata/framework/http', 'type-import @getstrata/framework']);
	});

	test('throws on source Bun cannot parse', () => {
		expect(() => moduleImports('import { from', 'broken.ts')).toThrow();
	});
});

describe('rules', () => {
	// The regex refused '../src/core/' and '../src/bootstrap/' wherever they pointed; resolving
	// the path refuses every escape from the application and allows its own src/bootstrap.
	test.each([
		['src/module.ts', '../../src/core/http/response', true],
		['src/http/controllers/Home.ts', '../../../../src/bootstrap/application', true],
		['resources/js/pages/home.tsx', '../../../../packages/strata-framework/cli/runCli', true],
		['src/module.ts', '../package.json', false],
		['tests/http.test.ts', '../src/bootstrap/application.ts', false],
		['src/http/controllers/Home.ts', '../../bootstrap/application', false],
		['src/module.ts', '#bootstrap/contracts', false],
	] as const)('%s importing %s escapes the application: %p', (file, specifier, forbidden) => {
		expect(OUTSIDE_APPLICATION.forbids(specifier, file)).toBe(forbidden);
	});

	test('generated applications get every rule, React pages and tests included', () => {
		expect(GENERATED_APP_SCOPES).toEqual([
			{
				roots: ['src', 'resources', 'tests'],
				rules: [OUTSIDE_APPLICATION, FRAMEWORK_INTERNALS],
			},
		]);
	});

	// One case per way a layer can reach out of itself or above itself.
	test.each([
		[CORE_DIRECTION, 'src/core/http/module.ts', '#bootstrap/application', true],
		[CORE_DIRECTION, 'src/core/http/module.ts', '@getstrata/framework/model', true],
		[CORE_DIRECTION, 'src/core/http/module.ts', '../../bootstrap/application', true],
		[CORE_DIRECTION, 'src/core/http/module.ts', '../../../domain/fixture', true],
		[CORE_DIRECTION, 'src/core/http/module.ts', '#core/errors/http', true],
		[CORE_DIRECTION, 'src/core/http/module.ts', '/repository/src/domain/fixture', true],
		[CORE_DIRECTION, 'src/core/http/module.ts', '../errors/http', false],
		[BOOTSTRAP_DIRECTION, 'src/bootstrap/module.ts', '#core/../domain/fixture', true],
		[BOOTSTRAP_DIRECTION, 'src/bootstrap/module.ts', '#cli/runCli', true],
		[BOOTSTRAP_DIRECTION, 'src/bootstrap/module.ts', '#core/errors/http', false],
		[CLI_DIRECTION, 'packages/strata-framework/cli/cli.ts', '../src/model', true],
		[CLI_DIRECTION, 'packages/strata-framework/cli/cli.ts', '#bootstrap/application', false],
		[CLI_DIRECTION, 'packages/strata-framework/cli/runCli.ts', '../package.json', false],
		[PUBLIC_DIRECTION, 'packages/strata-framework/src/model.ts', '#cli/runCli', true],
		[PUBLIC_DIRECTION, 'packages/strata-framework/src/model.ts', '../../../src/core/x', true],
		[
			GENERATOR_DIRECTION,
			'packages/create-strata/src/generate.ts',
			'../../strata-framework/cli/runCli',
			true,
		],
		[GENERATOR_DIRECTION, 'packages/create-strata/src/generate.ts', '#cli/capabilities', false],
		[ORM_INTERNALS, 'src/bootstrap/module.ts', '#core/database/tableQuery', true],
		[ORM_INTERNALS, 'src/bootstrap/module.ts', '#core/database/modelFacade', true],
		[ORM_INTERNALS, 'src/bootstrap/module.ts', '#core/database/modelMapper', true],
		[ORM_INTERNALS, 'src/bootstrap/module.ts', '#core/database/model', false],
		[ORM_INTERNALS, 'src/core/http/module.ts', '../database/ormInternal', true],
		[ORM_INTERNALS, 'src/core/http/module.ts', '../database/ormInternal.ts', true],
		[ORM_INTERNALS, 'src/core/events/outbox/worker.ts', '../../database/ormInternal', false],
		[ORM_INTERNALS, 'src/core/tenant/policy.ts', '../database/ormInternal', false],
	] as const)('%o: %s importing %s is refused: %p', (rule, file, specifier, forbidden) => {
		expect(rule.forbids(specifier, file)).toBe(forbidden);
	});

	test('the repository scopes hold every layer and the ORM internals', () => {
		expect(REPOSITORY_SCOPES.map(({ roots, rules }) => [roots[0], rules])).toEqual([
			['src/core', [CORE_DIRECTION, ORM_INTERNALS]],
			['src/bootstrap', [BOOTSTRAP_DIRECTION, ORM_INTERNALS]],
			['packages/strata-framework/cli', [CLI_DIRECTION, ORM_INTERNALS]],
			['packages/strata-framework/src', [PUBLIC_DIRECTION, ORM_INTERNALS]],
			['packages/create-strata', [GENERATOR_DIRECTION, ORM_INTERNALS]],
		]);
	});

	test('a file with a shebang is scanned', () => {
		expect(
			moduleImports("#!/usr/bin/env bun\nawait import('#bootstrap/application');\n", 'cli.ts').map(
				({ path }) => path,
			),
		).toEqual(['#bootstrap/application']);
	});
});

describe('checkImportRules', () => {
	const scope: ImportScope = {
		roots: ['src'],
		exempt: ['src/exempt.ts'],
		rules: GENERATED_APP_RULES,
	};

	test('flags each rejected import form in .ts and .tsx files', async () => {
		const base = await tree({
			'src/root.ts': "import { TableQuery } from '#core/database/tableQuery';\nvoid TableQuery;\n",
			'src/rootType.ts': "export type { Application } from '@getstrata/framework';\n",
			'src/barrel.ts':
				"import type { Model } from '#core/database/model';\nexport type { Model };\n",
			'src/relative.ts': "export * from '../../src/bootstrap/application';\n",
			'src/pages/Dynamic.tsx':
				"export default async () => <p>{(await import('#core/http/response')).name}</p>;\n",
			'src/clean.tsx':
				"import { jsonResponse } from '@getstrata/framework/http';\nexport default () => <p>{String(jsonResponse)}</p>;\n",
			'src/exempt.ts': "export * from '@getstrata/framework';\n",
			'src/node_modules/ignored.ts': "export * from '@getstrata/framework';\n",
			'src/dist/ignored.ts': "export * from '@getstrata/framework';\n",
		});

		const result = await checkImportRules(base, [scope]);

		expect(result.scanned).toBe(7);
		expect(result.violations.map(formatViolation).sort()).toEqual([
			"src/barrel.ts: '#core/database/model' (type-import) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes",
			"src/pages/Dynamic.tsx: '#core/http/response' (dynamic-import) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes",
			"src/relative.ts: '../../src/bootstrap/application' (import-statement) outside-application: import from @getstrata/framework/<area>, not a path outside the application",
			"src/root.ts: '#core/database/tableQuery' (import-statement) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes",
			"src/rootType.ts: '@getstrata/framework' (type-import) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes",
		]);
	});

	test('fails on a missing root, an empty root and unparsable source', async () => {
		const base = await tree({
			'empty/notes.md': 'no source\n',
			'broken/bad.ts': 'import { from\n',
		});

		const { violations } = await checkImportRules(base, [
			{ roots: ['missing', 'empty', 'broken'], rules: [CORE_DIRECTION] },
		]);

		expect(violations.map(({ file, rule }) => `${rule} ${file}`)).toEqual([
			'scan-root missing',
			'scan-root empty',
			'syntax broken/bad.ts',
		]);
	});
});

describe('importCycle', () => {
	test('names a runtime cycle through relative, alias, directory and re-export imports', async () => {
		const base = await tree({
			'src/a.ts': "import { b } from './nested';\nexport const a = b;\n",
			'src/nested/index.ts': "export { b } from '#core/b';\n",
			'src/core/b.ts': "import { a } from '../a.ts';\nexport const b = () => a;\n",
		});

		expect(await importCycle(base, 'src')).toEqual([
			'src/a.ts',
			'src/nested/index.ts',
			'src/core/b.ts',
			'src/a.ts',
		]);
	});

	test('passes type-only and dynamic imports back to an importer', async () => {
		const base = await tree({
			'src/a.ts': "import { b } from './b';\nexport type A = number;\nexport const a = b;\n",
			'src/b.ts':
				"import type { A } from './a';\nexport const b: A = 1;\nexport const load = () => import('./a');\n",
		});

		expect(await importCycle(base, 'src')).toBeUndefined();
	});
});
