import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { buildCorePackage, sourceForTypes } from '../../scripts/build-core';
import { readCoreBuildGraph } from '../../scripts/core-build-graph';

test('one split graph emits stable focused entries sharing a class without eagerly loading peers', async () => {
	const repository = await mkdtemp(join(tmpdir(), 'strata-split-proof-'));

	const packageDirectory = join(repository, 'packages/strata-core');

	async function put(path: string, content: string): Promise<void> {
		await mkdir(dirname(join(repository, path)), { recursive: true });
		await writeFile(join(repository, path), content);
	}

	try {
		await put(
			'packages/strata-core/package.json',
			JSON.stringify({
				name: '@getstrata/core',
				version: '0.0.0',
				type: 'module',
				engines: { bun: '>=1.4.5' },
				files: ['dist'],
				exports: {
					'.': {
						types: './dist/framework/public-api.d.ts',
						import: './dist/index.js',
						default: './dist/index.js',
					},
					'./leaf': {
						types: './dist/core/leaf.d.ts',
						import: './dist/entries/leaf.js',
						default: './dist/entries/leaf.js',
					},
				},
				imports: {},
			}),
		);
		await put('src/core/leaf.ts', 'export class Identity {}\n');
		await put(
			'src/core/unrelated.ts',
			'Reflect.set(globalThis, Symbol.for("split.unrelated"), true);\n',
		);
		await put(
			'src/framework/public-api.ts',
			[
				'import "../core/unrelated";',
				'export { Identity } from "@getstrata/core/leaf";',
				'export async function optional() { return import("strata-absent-optional-peer"); }',
			].join('\n'),
		);
		await buildCorePackage(packageDirectory);
		const dist = join(packageDirectory, 'dist');

		const graph = await readCoreBuildGraph(dist);

		expect(graph.some((file) => file.path.startsWith('chunks/'))).toBe(true);
		expect(graph.some((file) => file.path === 'index.js')).toBe(true);
		expect(graph.some((file) => file.path === 'entries/leaf.js')).toBe(true);
		// Every built entry refuses other runtimes before its imports run.
		expect(await Bun.file(join(dist, 'entries/leaf.js')).text()).toContain(
			'@getstrata/core requires Bun >= 1.4.5.',
		);
		await put(
			'consumer.mjs',
			[
				'import assert from "node:assert/strict";',
				'const leaf = await import("./packages/strata-core/dist/entries/leaf.js");',
				'assert.equal(Reflect.get(globalThis, Symbol.for("split.unrelated")), undefined);',
				'assert.deepEqual(Object.keys(leaf), ["Identity"]);',
				'const root = await import("./packages/strata-core/dist/index.js");',
				'assert.equal(Reflect.get(globalThis, Symbol.for("split.unrelated")), true);',
				'assert.equal(leaf.Identity, root.Identity);',
				'assert.ok(new leaf.Identity() instanceof root.Identity);',
				'await assert.rejects(root.optional, /strata-absent-optional-peer/);',
			].join('\n'),
		);
		const child = Bun.spawn([process.execPath, join(repository, 'consumer.mjs')], {
			cwd: repository,
			stdout: 'pipe',
			stderr: 'pipe',
		});

		const [status, out, err] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);

		expect(status, out + err).toBe(0);
		// Incomplete tarball/copy layouts must fail graph verification instead of hiding orphan chunks.
		const chunk = graph.find((file) => file.path.startsWith('chunks/'));

		if (!chunk) {
			throw new Error('Expected shared chunks in the build output.');
		}

		await rm(join(dist, chunk.path));
		await expect(readCoreBuildGraph(dist)).rejects.toThrow('Missing or escaping split dependency');
	} finally {
		await rm(repository, { recursive: true, force: true });
	}
});

test('core type targets resolve to canonical source and reject escaping declarations', () => {
	expect(sourceForTypes('/project', './dist/core/contracts/token.d.ts')).toBe(
		'/project/src/core/contracts/token.ts',
	);
	for (const target of ['./dist/../secret.d.ts', './dist/entries/private.d.ts', '/outside.d.ts']) {
		expect(() => sourceForTypes('/project', target)).toThrow('Unsupported core declaration target');
	}
});
