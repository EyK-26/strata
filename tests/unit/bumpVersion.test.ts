import { describe, expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	compareVersions,
	insertChangelogEntry,
	parseVersion,
	retargetStrataPins,
	setPackageVersion,
	setReadmePackageVersion,
} from '../../scripts/bump-version.ts';

describe('parseVersion', () => {
	test('accepts a bare semver core', () => {
		expect(parseVersion('1.0.7')).toEqual([1, 0, 7]);
		expect(parseVersion(' 10.20.30 ')).toEqual([10, 20, 30]);
	});

	test('rejects prereleases, partials, and prefixes', () => {
		for (const value of ['v1.0.7', '1.0', '1.0.7-rc.1', '1.0.7+build', '']) {
			expect(parseVersion(value)).toBeNull();
		}
	});
});

describe('compareVersions', () => {
	test('orders by major, then minor, then patch', () => {
		expect(compareVersions('1.0.7', '1.0.6')).toBe(1);
		expect(compareVersions('1.0.6', '1.0.7')).toBe(-1);
		expect(compareVersions('1.0.6', '1.0.6')).toBe(0);
		expect(compareVersions('2.0.0', '1.99.99')).toBe(1);
		expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
	});

	test('throws on a non-semver operand', () => {
		expect(() => compareVersions('1.0.7', 'nope')).toThrow('Not a semver version: nope');
	});
});

describe('setPackageVersion', () => {
	test('rewrites only the top-level version field', () => {
		const before = `{
  "name": "@getstrata/framework",
  "version": "1.0.6",
  "dependencies": {
    "react": "^19.2.0"
  }
}`;

		const after = setPackageVersion(before, '1.0.7');

		expect(after).toContain('"version": "1.0.7"');
		expect(after).toContain('"react": "^19.2.0"');
	});

	test('is idempotent', () => {
		const once = setPackageVersion('{\n  "version": "1.0.6"\n}', '1.0.7');

		expect(setPackageVersion(once, '1.0.7')).toBe(once);
	});
});

describe('retargetStrataPins', () => {
	test('moves object-form pins and leaves third-party pins alone', () => {
		const before = `"create-strata": "^1.0.6",
"@getstrata/framework": "^1.0.6",
"@getstrata/framework": "^1.0.6",
"react": "^19.2.0",
"typescript": "^5.9.2"`;

		const after = retargetStrataPins(before, '1.0.7');

		expect(after).toContain('"create-strata": "^1.0.7"');
		expect(after).toContain('"@getstrata/framework": "^1.0.7"');
		expect(after).toContain('"@getstrata/framework": "^1.0.7"');
		expect(after).toContain('"react": "^19.2.0"');
		expect(after).toContain('"typescript": "^5.9.2"');
	});

	test('moves the assertion form used by the starter tests', () => {
		const before = `expect(pkg.dependencies["@getstrata/framework"]).toBe("^1.0.6");`;

		expect(retargetStrataPins(before, '1.0.7')).toBe(
			`expect(pkg.dependencies["@getstrata/framework"]).toBe("^1.0.7");`,
		);
	});

	test('keeps an exact pin exact', () => {
		expect(retargetStrataPins('"@getstrata/framework": "1.0.6"', '1.0.7')).toBe(
			'"@getstrata/framework": "1.0.7"',
		);
	});

	test('moves the create-strata pin', () => {
		expect(retargetStrataPins('"create-strata": "^1.0.6"', '1.0.7')).toBe(
			'"create-strata": "^1.0.7"',
		);
	});

	test('moves single-quoted starter pins and assertions without changing their quotes', () => {
		const before = `'create-strata': '^1.0.6',
'@getstrata/framework': '^1.0.6',
'@getstrata/framework': '^1.0.6',
'react': '^19.2.0',
expect(pkg.dependencies['@getstrata/framework']).toBe('^1.0.6');`;

		expect(retargetStrataPins(before, '2.0.0')).toBe(`'create-strata': '^2.0.0',
'@getstrata/framework': '^2.0.0',
'@getstrata/framework': '^2.0.0',
'react': '^19.2.0',
expect(pkg.dependencies['@getstrata/framework']).toBe('^2.0.0');`);
	});

	test('leaves a non-caret value untouched', () => {
		const before = 'pkg.dependencies["@getstrata/framework"] = localPackagePath;';

		expect(retargetStrataPins(before, '1.0.7')).toBe(before);
	});

	test('does not reach across lines', () => {
		const before = '"@getstrata/framework"\n"^1.0.6"';

		expect(retargetStrataPins(before, '1.0.7')).toBe(before);
	});

	test('is idempotent', () => {
		const once = retargetStrataPins('"@getstrata/framework": "^1.0.6"', '1.0.7');

		expect(retargetStrataPins(once, '1.0.7')).toBe(once);
	});
});

describe('setReadmePackageVersion', () => {
	const readme = `# Strata

Package version: **1.0.8**

| Package | What it is |
`;

	test('rewrites the Package version: line', () => {
		expect(setReadmePackageVersion(readme, '1.0.9')).toContain('Package version: **1.0.9**');
		expect(setReadmePackageVersion(readme, '1.0.9')).not.toContain('Package version: **1.0.8**');
	});

	test('is idempotent', () => {
		const once = setReadmePackageVersion(readme, '1.0.9');

		expect(setReadmePackageVersion(once, '1.0.9')).toBe(once);
	});

	test('leaves unrelated version numbers alone', () => {
		const mixed = `${readme}\nSee 1.0.8 in the changelog.\n`;

		const after = setReadmePackageVersion(mixed, '1.0.9');

		expect(after).toContain('See 1.0.8 in the changelog.');
	});

	test('the committed README matches the lockstep package version', async () => {
		const root = join(import.meta.dir, '../..');

		const pkg = JSON.parse(
			await readFile(join(root, 'packages/strata-framework/package.json'), 'utf8'),
		) as {
			version: string;
		};

		const committed = await readFile(join(root, 'README.md'), 'utf8');

		expect(committed).toContain(`Package version: **${pkg.version}**`);
	});
});

describe('insertChangelogEntry', () => {
	const changelog = `# @getstrata/framework changelog

## 1.0.6

- Something shipped.
`;

	test('inserts a new section directly under the title', () => {
		const after = insertChangelogEntry(changelog, '1.0.7', '- New thing.');

		const lines = after.split('\n');

		expect(lines[0]).toBe('# @getstrata/framework changelog');
		expect(lines[2]).toBe('## 1.0.7');
		expect(after).toContain('- New thing.');
		expect(after.indexOf('## 1.0.7')).toBeLessThan(after.indexOf('## 1.0.6'));
	});

	test('does not duplicate an existing section', () => {
		expect(insertChangelogEntry(changelog, '1.0.6', '- Ignored.')).toBe(changelog);
	});

	test('writes a heading with no notes when none are given', () => {
		expect(insertChangelogEntry(changelog, '1.0.7')).toContain('## 1.0.7');
	});

	test('prepends when the document has no title', () => {
		expect(insertChangelogEntry('stray text\n', '1.0.7', '- New.')).toStartWith('## 1.0.7');
	});
});

describe('bump workspace install contract', () => {
	test('a major bump updates both packages and their pins and leaves frozen install/dedupe stable', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-bump-contract-'));

		const names = ['strata-framework', 'create-strata'];

		const pinned = [
			'tests/integration/cli/starterGenerate.test.ts',
			'tests/unit/cli/starterTemplate.test.ts',
		];

		const write = async (path: string, value: string) => {
			await mkdir(join(root, path, '..'), { recursive: true });
			await Bun.write(join(root, path), value);
		};

		const run = async (args: string[]) => {
			const process = Bun.spawn(['bun', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });

			const [stdout, stderr, code] = await Promise.all([
				new Response(process.stdout).text(),
				new Response(process.stderr).text(),
				process.exited,
			]);

			if (code !== 0) {
				throw new Error(`${args.join(' ')} failed: ${stdout} ${stderr}`);
			}
		};

		try {
			await write(
				'package.json',
				JSON.stringify({
					name: 'strata-bump-fixture',
					private: true,
					workspaces: ['packages/*'],
					dependencies: {
						'@getstrata/framework': 'workspace:*',
						'create-strata': 'workspace:*',
					},
				}),
			);
			for (const name of names) {
				const published = name === 'create-strata' ? name : '@getstrata/framework';

				await write(
					`packages/${name}/package.json`,
					JSON.stringify({ name: published, version: '1.0.0' }, null, 2),
				);
				await write(`packages/${name}/CHANGELOG.md`, `# ${published}\n\n## 1.0.0\n`);
			}

			for (const file of [
				'scripts/bump.ts',
				'scripts/bump-version.ts',
				'scripts/stable-version.ts',
			]) {
				await write(file, await readFile(join(import.meta.dir, '../..', file), 'utf8'));
			}

			await write('README.md', 'Package version: **1.0.0**');
			for (const file of pinned) {
				await write(file, '{"@getstrata/framework": "^1.0.0"}');
			}

			// The generator as it is: a generated application's pin follows its package version.
			await cp(
				join(import.meta.dir, '../../packages/create-strata/src'),
				join(root, 'packages/create-strata/src'),
				{ recursive: true },
			);

			await run(['install', '--ignore-scripts']);
			await run(['scripts/bump.ts', '2.0.0']);
			const generator = await Bun.file(join(root, 'packages/create-strata/package.json')).json();

			expect(generator.version).toBe('2.0.0');
			for (const file of pinned) {
				expect(await readFile(join(root, file), 'utf8'), file).toContain(
					'"@getstrata/framework": "^2.0.0"',
				);
			}

			// The checkout's aliases, through which the generator reads the framework.
			await write(
				'tsconfig.json',
				JSON.stringify({
					compilerOptions: {
						paths: {
							'#core/*': ['./src/core/*'],
							'#cli/*': ['./packages/strata-framework/cli/*'],
						},
					},
				}),
			);

			// What the generator reads of the framework, which no bump writes.
			for (const directory of ['src', 'packages/strata-framework/cli']) {
				await symlink(join(import.meta.dir, '../..', directory), join(root, directory));
			}

			await write(
				'generated.ts',
				`import { decide } from './packages/create-strata/src/decisions.ts';
import { renderPackageJson } from './packages/create-strata/src/renderProjectMetadata.ts';
const manifest = JSON.parse(renderPackageJson('shop', decide({})));
if (manifest.dependencies['@getstrata/framework'] !== '2.0.0') {
	throw new Error(manifest.dependencies['@getstrata/framework']);
}
`,
			);
			await run(['generated.ts']);

			const lock = await readFile(join(root, 'bun.lock'), 'utf8');

			expect(lock).not.toContain('"^1.0.0"');
			await run(['install', '--frozen-lockfile', '--ignore-scripts']);
			await run(['dedupe']);
			expect(await readFile(join(root, 'bun.lock'), 'utf8')).toBe(lock);
			await run(['scripts/bump.ts', '2.0.0']);
			expect(await readFile(join(root, 'bun.lock'), 'utf8')).toBe(lock);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 15_000);
});
