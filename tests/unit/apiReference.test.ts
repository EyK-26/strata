import { expect, test } from 'bun:test';
import { join } from 'node:path';

import {
	PACKAGE_MANIFESTS,
	packageApi,
	renderApiReference,
} from '../../scripts/generate-api-reference';

test('API catalog is deterministic and reproduces the checked-in public import paths', async () => {
	const root = join(import.meta.dir, '../..');

	const packages = await Promise.all(
		PACKAGE_MANIFESTS.map(async (path) => packageApi(await Bun.file(join(root, path)).json())),
	);

	const expected = await Bun.file(join(root, 'docs/API-REFERENCE.md')).text();

	expect(renderApiReference(packages)).toBe(expected);
	expect(renderApiReference([...packages].reverse())).toBe(expected);
	expect(expected).toContain('@getstrata/framework/model');
	expect(expected).toContain('@getstrata/framework/application');
	expect(expected).not.toMatch(/@getstrata\/(core|bootstrap)/);
	expect(expected).not.toContain('dist/');
	expect(expected).not.toContain('../src/');
});

test('catalog preserves declared subpaths, ignores conditions and rejects invalid manifests', () => {
	const catalog = renderApiReference([
		packageApi({
			name: '@getstrata/example',
			exports: {
				'./z': { types: './types/z.d.ts', import: './dist/z.js' },
				'.': { import: './dist/index.js' },
				'./a': { default: './dist/a.js' },
			},
		}),
	]);

	expect(catalog.indexOf('example/a')).toBeLessThan(catalog.indexOf('example/z'));
	expect(catalog).not.toContain('types/z.d.ts');
	expect(catalog).toContain('@getstrata/example` — root barrel');
	for (const input of [
		null,
		{},
		{ name: 'x', exports: [] },
		{ name: 'x', exports: { invalid: {} } },
		{ name: 'x', exports: { './bad\npath': {} } },
	]) {
		expect(() => packageApi(input)).toThrow(TypeError);
	}
});
