import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { comparisonSides, parseOptions } from '../../scripts/bench-commerce-options';
import {
	packageIdentity,
	packageNames,
	packedArtifact,
	validatePackageVersion,
	verifyInstall,
	verifyPackageLock,
} from '../../scripts/bench-commerce-packages';

const output = 'shop.jsonl';

const version = '14.1.0';

const name = '@getstrata/core';

const integrity = `sha512-${'A'.repeat(86)}==`;

describe('commerce benchmark options', () => {
	test('keeps explicit provenance for equal versions across comparison modes', () => {
		expect(parseOptions([output])).toMatchObject({ baseline: version, comparison: 'application' });
		expect(parseOptions([output, '--baseline=15.0.0', '--fixed-source', '--wire=0'])).toMatchObject(
			{
				baseline: '15.0.0',
				comparison: 'explicit',
				wire: 0,
			},
		);
		expect(comparisonSides('application', false)).toEqual([
			{ side: 'A', packaged: false, candidateGenerator: false, modelApi: 'explicit' },
			{ side: 'B', packaged: true, candidateGenerator: true, modelApi: 'static' },
		]);
		expect(comparisonSides('selection', false).map(({ packaged }) => packaged)).toEqual([
			true,
			true,
		]);
		expect(comparisonSides('same-version', false).map(({ packaged }) => packaged)).toEqual([
			false,
			false,
		]);
	});

	for (const args of [
		['--baseline=latest'],
		['--baseline=14.01.0'],
		['--baseline=9007199254740992.0.0'],
		['--baseline=14.1.0', '--baseline=15.0.0'],
		['--comparison=other'],
		['--comparison=selection', '--fixed-source'],
		['--wire=-1'],
		['--wire=0', '--redis-control=a.tgz'],
		['--quick='],
	]) {
		test(`rejects ${args.join(' ')}`, () => {
			expect(() => parseOptions([output, ...args])).toThrow();
		});
	}
});

describe('commerce package identity', () => {
	test('requires all five local package names and derives the version from their manifests', () => {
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
		expect(() => packageIdentity({ name: '@getstrata/bootstrap', version }, name, version)).toThrow(
			'Wrong package name',
		);
	});

	test('requires the full archive path and checksum in the actual lock entry', () => {
		const root = '/consumer';

		const archive = '/owned/core-14.1.0.tgz';

		const registry = { name, version, integrity } as const;

		const packed = { ...registry, archive };

		const registryLock = [`${name}@${version}`, '', {}, integrity];

		const spec = `file:${archive}`;

		expect(() => verifyPackageLock(root, registry, version, registryLock)).not.toThrow();
		expect(() =>
			verifyPackageLock(root, packed, spec, [`${name}@../owned/core-14.1.0.tgz`, {}, integrity]),
		).not.toThrow();
		expect(() => verifyPackageLock(root, packed, spec, registryLock)).toThrow('Wrong archive path');
		expect(() =>
			verifyPackageLock(root, registry, version, [`${name}@${archive}`, {}, integrity]),
		).toThrow('Wrong registry lock');
		expect(() =>
			verifyPackageLock(root, packed, spec, [`${name}@/other/core-14.1.0.tgz`, {}, integrity]),
		).toThrow('Wrong archive path');
		expect(() =>
			verifyPackageLock(root, registry, version, [`${name}@${version}`, '', {}, 'different']),
		).toThrow('Wrong lock integrity');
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
			await expect(packedArtifact(name, '15.0.0', archive)).rejects.toThrow(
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
