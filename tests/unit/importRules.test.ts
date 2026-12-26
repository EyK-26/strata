import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
	checkImportRules,
	formatViolation,
	FRAMEWORK_INTERNALS,
	GENERATED_APP_RULES,
	GENERATED_APP_SCOPES,
	type ImportScope,
	moduleImports,
	OUTSIDE_APPLICATION,
	REPOSITORY_SCOPES,
	ROOT_ENTRY,
	SHARED_BARREL,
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
				`import type { Props } from '@getstrata/core';
const Page = async (props: Props) => {
	const { view } = await import('@getstrata/core/http');
	return <p>Don't import('jsx-text') here: {view}</p>;
};
export default Page;
`,
				'Page.tsx',
			).filter((edge) => edge.includes('@getstrata')),
		).toEqual(['dynamic-import @getstrata/core/http', 'type-import @getstrata/core']);
	});

	test('throws on source Bun cannot parse', () => {
		expect(() => moduleImports('import { from', 'broken.ts')).toThrow();
	});
});

describe('rules', () => {
	// One case per input class the three regex checks rejected, plus the forms they allowed.
	test.each([
		[ROOT_ENTRY, '@getstrata/core', true],
		[ROOT_ENTRY, '@getstrata/core/database/model', false],
		[ROOT_ENTRY, '@getstrata/core-extension', false],
		[SHARED_BARREL, '@getstrata/core/database', true],
		[SHARED_BARREL, '@getstrata/core/http', true],
		[SHARED_BARREL, '@getstrata/core/database/model', false],
		[SHARED_BARREL, '@getstrata/core/http/response', false],
		[SHARED_BARREL, '@getstrata/bootstrap/contracts', false],
	] as const)('%o forbids %s: %p', (rule, specifier, forbidden) => {
		expect(rule.forbids(specifier, 'src/module.ts')).toBe(forbidden);
	});

	// The regex refused '../src/core/' and '../src/bootstrap/' wherever they pointed; resolving
	// the path refuses every escape from the application and allows its own src/bootstrap.
	test.each([
		['src/module.ts', '../../src/core/http/response', true],
		['src/http/controllers/Home.ts', '../../../../src/bootstrap/application', true],
		['resources/js/pages/home.tsx', '../../../../packages/strata-cli/src/runCli', true],
		['src/module.ts', '../package.json', false],
		['tests/http.test.ts', '../src/bootstrap/application.ts', false],
		['src/http/controllers/Home.ts', '../../bootstrap/application', false],
		['src/module.ts', '@getstrata/bootstrap/contracts', false],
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

	test('only the public API assembles the root entry and the HTTP barrel', () => {
		expect(REPOSITORY_SCOPES).toEqual([
			{
				roots: ['src', 'packages/strata-starter/src'],
				exempt: ['src/framework/public-api.ts'],
				rules: [ROOT_ENTRY],
			},
			{
				roots: ['src', 'tests', 'packages/strata-starter/src'],
				exempt: ['src/core/http/index.ts', 'src/framework/public-api.ts'],
				rules: [SHARED_BARREL],
			},
		]);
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
			'src/root.ts': "import { TableQuery } from '@getstrata/core';\nvoid TableQuery;\n",
			'src/rootType.ts': "export type { Application } from '@getstrata/core';\n",
			'src/barrel.ts':
				"import type { Model } from '@getstrata/core/database';\nexport type { Model };\n",
			'src/relative.ts': "export * from '../../src/bootstrap/application';\n",
			'src/pages/Dynamic.tsx':
				"export default async () => <p>{(await import('@getstrata/core/http')).name}</p>;\n",
			'src/clean.tsx':
				"import { jsonResponse } from '@getstrata/framework/http';\nexport default () => <p>{String(jsonResponse)}</p>;\n",
			'src/exempt.ts': "export * from '@getstrata/core';\n",
			'src/node_modules/ignored.ts': "export * from '@getstrata/core';\n",
			'src/dist/ignored.ts': "export * from '@getstrata/core';\n",
		});

		const result = await checkImportRules(base, [scope]);

		expect(result.scanned).toBe(7);
		expect(result.violations.map(formatViolation).sort()).toEqual([
			"src/barrel.ts: '@getstrata/core/database' (type-import) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes, not @getstrata/core or @getstrata/bootstrap",
			"src/pages/Dynamic.tsx: '@getstrata/core/http' (dynamic-import) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes, not @getstrata/core or @getstrata/bootstrap",
			"src/relative.ts: '../../src/bootstrap/application' (import-statement) outside-application: import from @getstrata/framework/<area>, not a path outside the application",
			"src/root.ts: '@getstrata/core' (import-statement) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes, not @getstrata/core or @getstrata/bootstrap",
			"src/rootType.ts: '@getstrata/core' (type-import) framework-internals: import from @getstrata/framework/<area>, such as @getstrata/framework/model or /routes, not @getstrata/core or @getstrata/bootstrap",
		]);
	});

	test('fails on a missing root, an empty root and unparsable source', async () => {
		const base = await tree({
			'empty/notes.md': 'no source\n',
			'broken/bad.ts': 'import { from\n',
		});

		const { violations } = await checkImportRules(base, [
			{ roots: ['missing', 'empty', 'broken'], rules: [ROOT_ENTRY] },
		]);

		expect(violations.map(({ file, rule }) => `${rule} ${file}`)).toEqual([
			'scan-root missing',
			'scan-root empty',
			'syntax broken/bad.ts',
		]);
	});
});
