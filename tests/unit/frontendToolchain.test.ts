import { describe, expect, test } from 'bun:test';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { generateProject, resolveTemplateRoot } from '../../packages/strata-starter/src/generate';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../packages/strata-starter/src/parseArgs';

describe('frontend toolchain', () => {
	for (const mode of ['react', 'api'] as const) {
		test(`${mode} starter keeps its frontend dependencies and sources in the project`, async () => {
			const root = await mkdtemp(join(tmpdir(), 'strata-frontend-toolchain-'));

			const directory = join(root, 'app');

			const args = ['frontend-contract', '--yes', '--no-docker'];

			if (mode === 'api') {
				args.push('--frontend', 'api');
			}

			const layers = layersFromFlags(parseCreateStrataArgs(args));

			expect(layers.frontend).toBe(mode);
			expect(layers.auth).toBe(mode === 'api' ? 'token' : 'cookie');
			try {
				generateProject({
					projectName: 'frontend-contract',
					targetDir: directory,
					layers,
					templateRoot: resolveTemplateRoot(),
				});
				const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));

				const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };

				expect(manifest.scripts.dev).toBe('strata dev');
				expect(manifest.scripts.start).toBe('strata start');
				expect(manifest.scripts['frontend:build']).toBeUndefined();
				expect(manifest.scripts['frontend:dev']).toBeUndefined();
				// The exact lists: React is the only page renderer, and no bundler or other
				// template engine comes with either starter.
				expect(Object.keys(manifest.dependencies).sort()).toEqual([
					'@getstrata/bootstrap',
					'@getstrata/cli',
					'@getstrata/core',
					...(mode === 'react' ? ['react', 'react-dom'] : []),
				]);
				expect(Object.keys(manifest.devDependencies).sort()).toEqual([
					'@types/bun',
					...(mode === 'react' ? ['@types/react', '@types/react-dom'] : []),
					'typescript',
				]);
				await expect(access(join(directory, 'frontend'))).rejects.toThrow();

				if (mode === 'react') {
					expect(dependencies.react).toBeString();
					expect(dependencies['react-dom']).toBeString();
					const renderer = await readFile(join(directory, 'resources/js/render.tsx'), 'utf8');

					expect(renderer).toContain('react-dom/server');
					expect(renderer).toContain('renderToString');
					const tsconfig = JSON.parse(await readFile(join(directory, 'tsconfig.json'), 'utf8'));

					expect(tsconfig.compilerOptions.jsx).toBe('react-jsx');
					for (const path of [
						'resources/js/render.tsx',
						'resources/js/Layouts/App.tsx',
						'resources/js/Pages/Home.tsx',
						'resources/js/Pages/Auth/Login.tsx',
					]) {
						await access(join(directory, path));
						expect(
							tsconfig.include.some((pattern: string) => new Bun.Glob(pattern).match(path)),
						).toBe(true);
					}
				} else {
					expect(dependencies.react).toBeUndefined();
					expect(dependencies['react-dom']).toBeUndefined();
					await expect(access(join(directory, 'resources/js'))).rejects.toThrow();
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		});
	}
});
