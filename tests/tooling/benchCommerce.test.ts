import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseOptions } from '../../scripts/bench-commerce-options';
import {
	committedFile,
	extractCommit,
	frameworkSources,
	generatorNames,
	packageIdentity,
	packageNames,
	packedArtifact,
	resolveCommit,
	runtimeNames,
	validatePackageVersion,
	verifyInstall,
	verifyPackageLock,
} from '../../scripts/bench-commerce-packages';

const output = 'shop.jsonl';

const version = '15.1.0';

const name = '@getstrata/framework';

const integrity = `sha512-${'A'.repeat(86)}==`;

describe('commerce benchmark options', () => {
	test('compares a named base and fixes the generated source for diagnostics', () => {
		expect(parseOptions([output, '--base=origin/main'])).toMatchObject({
			base: 'origin/main',
			fixed: false,
			wire: null,
		});
		expect(parseOptions([output, '--base=a1b2', '--fixed-source', '--wire=0'])).toMatchObject({
			fixed: true,
			wire: 0,
		});
		expect(parseOptions([output, '--base=a1b2', '--redis-control'])).toMatchObject({
			fixed: true,
			redisControl: true,
		});
	});

	for (const args of [
		[],
		['--base='],
		['--base=a', '--base=b'],
		['--base=a', '--other=b'],
		['--base=a', '--fixed-source=yes'],
		['--base=a', '--wire=-1'],
		['--base=a', '--wire=0', '--redis-control'],
		['--base=a', '--redis-control=a.tgz'],
		['--base=a', '--quick='],
	]) {
		test(`rejects ${args.join(' ') || 'a run without a base'}`, () => {
			expect(() => parseOptions([output, ...args])).toThrow();
		});
	}
});

describe('commerce base checkout', () => {
	test('extracts the files of the commit, not of the working tree', async () => {
		const root = await mkdtemp(join(tmpdir(), 'bench-commerce-base-'));

		try {
			const repository = join(root, 'repository');

			await mkdir(repository);
			const git = (...args: string[]) => {
				const child = Bun.spawnSync(
					['git', '-c', 'user.name=bench', '-c', 'user.email=bench@example.test', ...args],
					{ cwd: repository, env: { PATH: process.env.PATH, HOME: root } },
				);

				expect(child.exitCode).toBe(0);
			};

			git('init', '--quiet');
			await Bun.write(join(repository, 'package.json'), 'committed');
			git('add', '.');
			git('commit', '--quiet', '--message=base');
			await Bun.write(join(repository, 'package.json'), 'edited');
			await Bun.write(join(repository, 'untracked'), '');

			const commit = resolveCommit(repository, 'HEAD');

			expect(commit).toMatch(/^[0-9a-f]{40}$/);
			await extractCommit(repository, commit, join(root, 'base'));
			expect(await Bun.file(join(root, 'base/package.json')).text()).toBe('committed');
			expect(await Bun.file(join(root, 'base/untracked')).exists()).toBe(false);
			expect(committedFile(repository, commit, 'package.json').toString()).toBe('committed');
			expect(() => committedFile(repository, commit, 'untracked')).toThrow('Cannot read');
			expect(() => resolveCommit(repository, 'missing')).toThrow('git rev-parse');
			expect(() => resolveCommit(repository, '--all')).toThrow('git rev-parse');
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
});

describe('commerce framework identity', () => {
	test('names the framework sources of a checkout by their bytes', async () => {
		const root = await mkdtemp(join(tmpdir(), 'bench-commerce-sources-'));

		try {
			await expect(frameworkSources(root)).rejects.toThrow('No framework sources');
			await Bun.write(join(root, 'packages/strata-framework/package.json'), '{}');
			await Bun.write(join(root, 'src/core/a.ts'), 'one');

			const first = await frameworkSources(root);

			expect(first.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
			expect(await frameworkSources(root)).toEqual(first);
			await Bun.write(join(root, 'src/core/a.ts'), 'two');
			expect((await frameworkSources(root)).integrity).not.toBe(first.integrity);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
});

describe('commerce package identity', () => {
	test('requires every local package name and derives the version from their manifests', () => {
		const manifests = packageNames.map((name) => ({ name, version: '15.0.0' }));

		expect(validatePackageVersion(manifests)).toBe('15.0.0');
		expect(() => validatePackageVersion(manifests.slice(0, -1))).toThrow(
			'Wrong local package names',
		);
		expect(() =>
			validatePackageVersion(
				manifests.map((item) => (item.name === name ? { ...item, version } : item)),
			),
		).toThrow('Package versions are not in lockstep');
		expect(() => packageIdentity({ name, version }, name, '15.0.0')).toThrow(
			'Wrong package version',
		);
		expect(() => packageIdentity({ name: 'create-strata', version }, name, version)).toThrow(
			'Wrong package name',
		);
	});

	test('requires the full archive path and checksum in the actual lock entry', () => {
		const root = '/consumer';

		const archive = '/owned/core-14.1.0.tgz';

		const artifact = { name, version, integrity, archive } as const;

		const spec = `file:${archive}`;

		const entry = [`${name}@../owned/core-14.1.0.tgz`, {}, integrity];

		expect(() => verifyPackageLock(root, artifact, spec, entry)).not.toThrow();
		expect(() => verifyPackageLock(root, artifact, version, entry)).toThrow(
			'Wrong dependency spec',
		);
		expect(() =>
			verifyPackageLock(root, artifact, spec, [`${name}@${version}`, '', {}, integrity]),
		).toThrow('Wrong archive path');
		expect(() =>
			verifyPackageLock(root, artifact, spec, [`${name}@/other/core-14.1.0.tgz`, {}, integrity]),
		).toThrow('Wrong archive path');
		expect(() => verifyPackageLock(root, artifact, spec, [entry[0], {}, 'different'])).toThrow(
			'Wrong lock integrity',
		);
	});

	test('reads the tar manifest and rejects a different archive after installation', async () => {
		const root = await mkdtemp(join(tmpdir(), 'bench-commerce-test-'));

		try {
			const archive = join(root, 'core.tgz');

			const manifest = { name, version };

			await mkdir(join(root, 'package'));
			await Bun.write(join(root, 'package/package.json'), JSON.stringify(manifest));
			const tar = Bun.spawnSync(['tar', '-czf', archive, 'package'], { cwd: root });

			expect(tar.exitCode).toBe(0);
			await expect(packedArtifact(name, '16.0.0', archive)).rejects.toThrow(
				'Wrong package version',
			);
			const artifact = await packedArtifact(name, version, archive);

			await mkdir(join(root, 'node_modules', name), { recursive: true });
			await Bun.write(join(root, 'node_modules', name, 'package.json'), JSON.stringify(manifest));
			await Bun.write(
				join(root, 'package.json'),
				JSON.stringify({ dependencies: { [name]: `file:${artifact.archive}` } }),
			);
			await Bun.write(
				join(root, 'bun.lock'),
				JSON.stringify({ packages: { [name]: [`${name}@core.tgz`, {}, artifact.integrity] } }),
			);
			await verifyInstall(root, [artifact]);
			await Bun.write(archive, 'different');
			await expect(verifyInstall(root, [artifact])).rejects.toThrow('Archive changed');
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
});

test('the validator of the samples expects the packages the runner packs', async () => {
	const validator = await Bun.file(join(import.meta.dir, '../../scripts/bench-commerce.py')).text();

	for (const [list, names] of [
		['RUNTIME_PACKAGES', runtimeNames],
		['GENERATOR_PACKAGES', generatorNames],
	] as const) {
		const listed = new RegExp(`^${list} = \\{([^}]*)\\}`, 'm').exec(validator)?.[1] ?? '';

		expect([...listed.matchAll(/"([^"]+)"/g)].map(([, name]) => name).sort()).toEqual(
			[...names].sort(),
		);
	}
});
