import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ESLint } from 'eslint';

import {
	generateProject,
	resolveTemplateRoot,
} from '../../../packages/strata-starter/src/generate.ts';
import {
	layersFromFlags,
	parseCreateStrataArgs,
} from '../../../packages/strata-starter/src/parseArgs.ts';
import baselines from '../../fixtures/scaffolds/starter-rendering-canonical.sha256.json';
import profiles from '../../fixtures/scaffolds/starter-rendering-profiles.json';

const repoRoot = join(import.meta.dir, '../../..');

const eslint = new ESLint({ cwd: repoRoot, fix: false });

for (const { name, args, files: expected } of baselines) {
	test(`starter rendering matches the canonical file inventory and every byte: ${name}`, async () => {
		const layers = layersFromFlags(parseCreateStrataArgs(args));

		const root = await mkdtemp(join(tmpdir(), 'strata-starter-rendering-'));

		const directory = join(root, 'app');

		try {
			generateProject({
				projectName: 'render-contract',
				targetDir: directory,
				layers,
				templateRoot: resolveTemplateRoot(),
				// Exercise the existing workspace output mode so unrelated release bumps
				// do not rewrite these byte baselines. Published dependencies have their
				// own compiler, package and installed-runtime acceptance gates.
				workspaceDependencies: true,
			});
			const agents = await readFile(join(directory, 'AGENTS.md'), 'utf8');

			const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));

			expect(agents).toContain('# Building render-contract');
			expect(agents).toContain(
				`frontend=${layers.frontend}; database=postgres; auth=${layers.auth};`,
			);
			expect(agents).toContain('src/models/register.ts');
			expect(agents).toContain('transaction.model(Product)');
			expect(agents).not.toContain('validate:host');
			expect(agents).not.toContain('src/core/');
			expect(agents).not.toContain('STRATA_SCHEMA');
			for (const [, command] of agents.matchAll(/^bun run ([\w:]+)$/gm)) {
				expect(manifest.scripts[command as string]).toBeString();
			}

			expect(agents).not.toContain('bun run frontend:build');
			expect(agents.includes('resources/js/Pages/')).toBe(layers.frontend === 'react');
			expect(agents.includes('PostgreSQL RLS is selected')).toBe(layers.tenancy === 'rls');
			expect(agents.includes('No tenancy is selected')).toBe(layers.tenancy === 'none');
			expect(agents.includes('Development header auth is selected')).toBe(
				layers.auth === 'headers',
			);
			expect(agents.includes('Redis queued work needs')).toBe(layers.queue === 'redis');
			expect(await readFile(join(directory, 'README.md'), 'utf8')).toContain(
				'[AGENTS.md](AGENTS.md)',
			);
			const register = await readFile(join(directory, 'src/models/register.ts'), 'utf8');

			expect(register).not.toContain('repositoryDefinitions');
			expect(register).toContain('export const modelDefinitions = Object.freeze([');
			expect(register).not.toContain('registerModelClass');
			const composition = await readFile(join(directory, 'src/bootstrap/createApp.ts'), 'utf8');

			expect(composition).not.toContain('repositories: repositoryDefinitions');
			expect(composition).toContain('models: modelDefinitions');
			const actual: Record<string, unknown> = {};

			const lintDiagnostics: string[] = [];

			let lintedFiles = 0;

			async function visit(path: string): Promise<void> {
				for (const item of await readdir(path, { withFileTypes: true })) {
					const full = join(path, item.name);

					if (item.isDirectory()) {
						await visit(full);
					} else {
						const relative = full.slice(directory.length + 1);

						const contents = await readFile(full);

						actual[relative] = createHash('sha256').update(contents).digest('hex');

						if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(relative)) {
							lintedFiles++;
							const [result] = await eslint.lintText(contents.toString(), {
								filePath: join(repoRoot, 'generated-starter', relative),
							});

							if (!result) {
								throw new Error(`ESLint returned no result for ${relative}`);
							}

							for (const message of result.messages) {
								console.log(
									'Template-spacing',
									relative,
									JSON.stringify(
										contents
											.toString()
											.split('\n')
											.slice(message.line - 2, message.line),
									),
								);
								lintDiagnostics.push(
									`${relative}:${message.line}:${message.column} ${message.message}`,
								);
							}
						}
					}
				}
			}

			await visit(directory);
			console.log('Inventory-starter', name, JSON.stringify(actual));
			expect(lintDiagnostics).toEqual([]);
			expect(actual).toEqual(expected);
			expect(lintedFiles).toBeGreaterThan(0);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

test('canonical starter inventory covers eight representative profiles', () => {
	expect(baselines).toHaveLength(8);
	expect(baselines.map(({ name, args }) => ({ name, args }))).toEqual(profiles);
});
