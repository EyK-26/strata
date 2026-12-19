import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModuleDiscovery, ensureModulesLoaded } from '@getstrata/bootstrap/discoverModules';

const FIXTURE_MODULES = join(import.meta.dir, '../fixtures/discover-modules');

const EMPTY_MODULES = join(import.meta.dir, '../fixtures/empty-modules');

describe('discoverModules', () => {
	test('discovers fixture modules in route priority order', async () => {
		const modules = await ensureModulesLoaded({ directory: FIXTURE_MODULES });

		expect(modules.map((module) => module.order ?? 100)).toEqual([5, 10, 20]);
		expect(modules.map((module) => module.name)).toEqual(['organization', 'pages', 'reports']);
		expect(Object.isFrozen(modules)).toBe(true);
	});

	test('returns modules that expose routes or web routes', async () => {
		const modules = await ensureModulesLoaded({ directory: FIXTURE_MODULES });

		expect(modules.every((module) => module.name.length > 0)).toBe(true);
		expect(modules.some((module) => module.routes !== undefined)).toBe(true);
		expect(modules.some((module) => module.webRoutes !== undefined)).toBe(true);
	});

	test('independent application owners retain their results when another loads', async () => {
		const appA = createModuleDiscovery({ directory: FIXTURE_MODULES });

		const pendingA = appA.load();

		const appB = createModuleDiscovery({ directory: EMPTY_MODULES });

		const pendingB = appB.load();

		expect(appA.load()).toBe(pendingA);
		const [modulesA, modulesB] = await Promise.all([pendingA, pendingB]);

		expect(modulesA.map((module) => module.name)).toEqual(['organization', 'pages', 'reports']);
		expect(modulesB).toEqual([]);
		const appC = createModuleDiscovery({ manifest: [{ name: 'third' }] });

		expect(await appC.load()).toEqual([{ name: 'third' }]);
		expect(await appA.load()).toBe(modulesA);
		expect(modulesA.map((module) => module.name)).toEqual(['organization', 'pages', 'reports']);
		expect(await appB.load()).toBe(modulesB);
	});

	test('an owner captures manifest membership before discovery starts', async () => {
		const manifest = [{ name: 'original' }];

		const discovery = createModuleDiscovery({ manifest });

		manifest.splice(0, 1, { name: 'replacement' });
		const modules = await discovery.load();

		expect(modules.map((module) => module.name)).toEqual(['original']);
		expect(() => (modules as Array<unknown>).push({ name: 'injected' })).toThrow();
		expect(await discovery.load()).toBe(modules);
	});

	test('requires an explicit source', async () => {
		await expect(ensureModulesLoaded({})).rejects.toThrow('explicit directory or manifest');
	});

	test('only directories with one module entrypoint participate in discovery', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-module-entrypoints-'));

		try {
			for (const name of ['remainder', 'example', 'disabled']) {
				await mkdir(join(root, name));
			}

			await writeFile(join(root, 'remainder', '.ignored'), 'untracked branch artifact');
			await writeFile(join(root, 'example', 'index.ts'), 'export default { name: "example" };');
			await writeFile(
				join(root, 'disabled', 'index.ts'),
				'throw new Error("imported disabled module");',
			);
			const modules = await ensureModulesLoaded({ directory: root, exclude: ['disabled'] });

			expect(modules.map(({ name }) => name)).toEqual(['example']);
			await writeFile(join(root, 'example', 'index.mjs'), 'export default { name: "example" };');
			await expect(ensureModulesLoaded({ directory: root, exclude: ['disabled'] })).rejects.toThrow(
				'found 2',
			);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
});
