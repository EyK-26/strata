/**
 * Pins every file and byte the starter renders for eight profiles. Regenerate the fixture with
 * UPDATE_STARTER_RENDERING=1 and review the diff.
 */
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
import { majorOf, STARTER_VERSION } from '../../../packages/strata-starter/src/version.ts';
import baselines from '../../fixtures/scaffolds/starter-rendering-canonical.sha256.json';
import profiles from '../../fixtures/scaffolds/starter-rendering-profiles.json';
import { fixtureLayers, parseFixtureArgs } from '../../helpers/starterFixture.ts';

const repoRoot = join(import.meta.dir, '../../..');

const fixturePath = join(
	repoRoot,
	'tests/fixtures/scaffolds/starter-rendering-canonical.sha256.json',
);

const eslint = new ESLint({ cwd: repoRoot, fix: false });

/**
 * The release that generated the app, which README.md and .strata/generator.json record, is
 * hashed as a placeholder: a version bump must not rewrite these byte baselines. Only those
 * exact phrases are replaced; a bare version string can occur elsewhere (`10.0.0.0/8`).
 */
const VERSION_PHRASES: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
	'README.md': [
		[`\`create-strata\` ${STARTER_VERSION}.`, '`create-strata` <version>.'],
		[`\`bunx create-strata@${majorOf(STARTER_VERSION)} `, '`bunx create-strata@<major> '],
	],
	'.strata/generator.json': [[`"starter": "${STARTER_VERSION}"`, '"starter": "<version>"']],
};

function withoutStarterVersion(relative: string, contents: Buffer): Buffer {
	const phrases = VERSION_PHRASES[relative];

	if (!phrases) {
		return contents;
	}

	let text = contents.toString('utf8');

	for (const [phrase, placeholder] of phrases) {
		text = text.replaceAll(phrase, placeholder);
	}

	// The record is still there, and no other mention of the version escapes the placeholder.
	expect(text).toContain('<version>');
	expect(text).not.toContain(STARTER_VERSION);

	return Buffer.from(text);
}

for (const baseline of baselines) {
	const { name, args } = baseline;

	test(`starter rendering matches the canonical file inventory and every byte: ${name}`, async () => {
		const layers = fixtureLayers(parseFixtureArgs(args));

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
			expect(agents).toContain('Product.where({ name:');
			expect(agents).toContain('DB.transaction(() => Product.create(values))');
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
			expect(agents).not.toContain('Development header auth is selected');
			expect(agents.includes('Redis queued work needs')).toBe(layers.queue === 'redis');
			const readme = await readFile(join(directory, 'README.md'), 'utf8');

			expect(readme).toContain('[AGENTS.md](AGENTS.md)');
			const runtime = (await readFile(join(directory, '.bun-version'), 'utf8')).trim();

			expect(readme).toContain(`Bun >=${runtime} is required`);
			expect(manifest.engines.bun).toBe(`>=${runtime}`);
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

						actual[relative] = createHash('sha256')
							.update(withoutStarterVersion(relative, contents))
							.digest('hex');

						if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(relative)) {
							lintedFiles++;
							const [result] = await eslint.lintText(contents.toString(), {
								filePath: join(repoRoot, 'generated-starter', relative),
							});

							if (!result) {
								throw new Error(`ESLint returned no result for ${relative}`);
							}

							for (const message of result.messages) {
								lintDiagnostics.push(
									`${relative}:${message.line}:${message.column} ${message.message}`,
								);
							}
						}
					}
				}
			}

			await visit(directory);
			expect(lintDiagnostics).toEqual([]);

			if (process.env.UPDATE_STARTER_RENDERING === '1') {
				// Directory order varies between file systems; the fixture's does not.
				Reflect.set(baseline, 'files', Object.fromEntries(Object.entries(actual).sort()));
				await Bun.write(fixturePath, `${JSON.stringify(baselines, null, '\t')}\n`);
				expect(Bun.spawnSync([process.execPath, 'fmt', fixturePath]).exitCode).toBe(0);
			}

			expect(actual).toEqual(baseline.files);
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
