import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { internalNamesReachable } from '../../scripts/declaration-surface';

async function reachable(files: Readonly<Record<string, string>>) {
	const root = await mkdtemp(join(tmpdir(), 'strata-declarations-'));

	try {
		for (const [name, source] of Object.entries(files)) {
			await writeFile(join(root, name), source);
		}

		return internalNamesReachable(new Map([['pkg', join(root, 'index.d.ts')]]));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test.each([
	['a direct re-export', "export { ServiceContainer } from './internal.js';\n"],
	['a star re-export', "export * from './internal.js';\n"],
	[
		'a public signature',
		"import type { ServiceContainer } from './internal.js';\nexport interface Context {\n    container: ServiceContainer;\n}\n",
	],
	[
		'an import type, through another declaration',
		'interface Hidden {\n    container: import("./internal.js").ServiceContainer;\n}\nexport declare function boot(): Hidden;\n',
	],
])('an internal name exposed by %s is reported', async (_case, index) => {
	const found = await reachable({
		'index.d.ts': index,
		'internal.d.ts': 'export declare class ServiceContainer {\n}\n',
	});

	expect(found.join()).toContain('ServiceContainer');
});

test('a declaration no export refers to is not part of the surface', async () => {
	const found = await reachable({
		'index.d.ts': "export { boot } from './internal.js';\n",
		'internal.d.ts':
			'export declare class ServiceContainer {\n}\n/** Not a ServiceContainer. */\nexport declare function boot(): void;\nexport declare function assemble(): ServiceContainer;\n',
	});

	expect(found).toEqual([]);
});
