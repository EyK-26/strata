import { describe, expect, test } from 'bun:test';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { authLabel, decide } from '../../packages/create-strata/src/decisions.ts';
import { parseFlags } from '../../packages/create-strata/src/flags.ts';
import { generateProject, resolveTemplateRoot } from '../../packages/create-strata/src/generate';

describe('frontend toolchain', () => {
	for (const mode of ['react', 'api'] as const) {
		test(`${mode} starter keeps its frontend dependencies and sources in the project`, async () => {
			const root = await mkdtemp(join(tmpdir(), 'strata-frontend-toolchain-'));

			const directory = join(root, 'app');

			const args = ['frontend-contract', '--yes'];

			if (mode === 'api') {
				args.push('--frontend', 'api');
			}

			const flags = parseFlags(args);

			expect(authLabel(decide(flags))).toBe(mode === 'api' ? 'token' : 'cookie');
			try {
				generateProject({
					projectName: 'frontend-contract',
					targetDir: directory,
					flags,
					templateRoot: resolveTemplateRoot(),
				});
				const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));

				const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };

				expect(manifest.scripts.dev).toBe('strata dev');
				expect(manifest.scripts.start).toBe('strata start');
				expect(manifest.scripts['frontend:build']).toBeUndefined();
				expect(manifest.scripts['frontend:dev']).toBeUndefined();
				// The React starter includes the page renderer and the authenticator setup QR code.
				expect(Object.keys(manifest.dependencies).sort()).toEqual([
					'@getstrata/framework',
					...(mode === 'react' ? ['qrcode.react', 'react', 'react-dom'] : []),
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
					const tsconfig = JSON.parse(await readFile(join(directory, 'tsconfig.json'), 'utf8'));

					expect(tsconfig.compilerOptions.jsx).toBe('react-jsx');
					for (const path of [
						'resources/js/layout.tsx',
						'resources/js/pages/home.tsx',
						'resources/js/pages/auth/login.tsx',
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
