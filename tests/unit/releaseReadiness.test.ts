import { describe, expect, test } from 'bun:test';

import {
	checkPackagePeerCompatibility,
	checkReleaseReadiness,
	type PackageVersion,
	parseReleaseTag,
} from '../../scripts/release-readiness.ts';

const FIVE = (version: string): PackageVersion[] =>
	[
		'@getstrata/core',
		'@getstrata/bootstrap',
		'@getstrata/cli',
		'@getstrata/starter',
		'create-strata',
	].map((name) => ({ name, version }));

describe('parseReleaseTag', () => {
	test('accepts a v-prefixed semver core and returns the bare version', () => {
		expect(parseReleaseTag('v1.0.6')).toBe('1.0.6');
		expect(parseReleaseTag('  v10.20.30  ')).toBe('10.20.30');
	});

	test('rejects anything that is not a release tag', () => {
		for (const tag of ['1.0.6', 'v1.0', 'release-1.0.6', 'v1.0.6-rc.1', '', 'vX.Y.Z']) {
			expect(parseReleaseTag(tag)).toBeNull();
		}
	});
});

describe('lockstep versions', () => {
	test('returns the shared version when every package agrees', () => {
		expect(checkReleaseReadiness({ packages: FIVE('1.0.6') })).toEqual({
			version: '1.0.6',
			errors: [],
		});
	});

	test('names the drifting packages when versions disagree', () => {
		const packages = [...FIVE('1.0.6')];

		packages[2] = { name: '@getstrata/cli', version: '1.0.5' };

		const result = checkReleaseReadiness({ packages });

		expect(result.version).toBeNull();
		expect(result.errors[0]).toContain('not in lockstep');
		expect(result.errors[0]).toContain('1.0.5: @getstrata/cli');
	});

	test('rejects an empty or blank version', () => {
		expect(checkReleaseReadiness({ packages: [{ name: 'a', version: ' ' }] }).errors[0]).toContain(
			'Missing version for a',
		);
	});

	test('rejects an empty package set rather than reporting success', () => {
		expect(checkReleaseReadiness({ packages: [] }).errors).toEqual(['No packages were checked.']);
	});
});

describe('checkReleaseReadiness', () => {
	test('reports the releasable version when no tag is supplied', () => {
		const result = checkReleaseReadiness({ packages: FIVE('1.0.6') });

		expect(result).toEqual({ version: '1.0.6', errors: [] });
	});

	test('accepts a tag that matches every package', () => {
		expect(checkReleaseReadiness({ packages: FIVE('1.0.6'), tag: 'v1.0.6' }).errors).toEqual([]);
	});

	test('reproduces the v1.0.6 incident: tag ahead of package.json is refused', () => {
		const result = checkReleaseReadiness({ packages: FIVE('1.0.5'), tag: 'v1.0.6' });

		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain('Tag v1.0.6 does not match the package version 1.0.5');
	});

	test('refuses a malformed tag', () => {
		expect(checkReleaseReadiness({ packages: FIVE('1.0.6'), tag: '1.0.6' }).errors[0]).toContain(
			'is not a release tag',
		);
	});

	test('refuses re-tagging a version that is already on npm', () => {
		const result = checkReleaseReadiness({
			packages: FIVE('1.0.6'),
			tag: 'v1.0.6',
			publishedVersions: ['1.0.4', '1.0.5', '1.0.6'],
		});

		expect(result.errors[0]).toContain('already published');
	});

	test('allows an unpublished version through the npm check', () => {
		const result = checkReleaseReadiness({
			packages: FIVE('1.0.7'),
			tag: 'v1.0.7',
			publishedVersions: ['1.0.5', '1.0.6'],
		});

		expect(result.errors).toEqual([]);
	});

	test('does not invent a tag error when lockstep already failed', () => {
		const packages = [...FIVE('1.0.6')];

		packages[0] = { name: '@getstrata/core', version: '1.0.5' };

		const result = checkReleaseReadiness({ packages, tag: 'v1.0.6' });

		expect(result.version).toBeNull();
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain('not in lockstep');
	});
});

describe('release peer compatibility', () => {
	test('rejects a 2.0 CLI advertising 1.x core/bootstrap peers', () => {
		const packages = [
			{ name: '@getstrata/core', version: '2.0.0' },
			{ name: '@getstrata/bootstrap', version: '2.0.0' },
			{
				name: '@getstrata/cli',
				version: '2.0.0',
				peerDependencies: { '@getstrata/core': '^1.1.1', '@getstrata/bootstrap': '^1.1.1' },
			},
		];

		expect(checkPackagePeerCompatibility(packages)).toHaveLength(2);
		expect(checkReleaseReadiness({ packages }).errors.join(' ')).toContain(
			'incompatible with released 2.0.0',
		);
	});

	test('accepts compatible ranges and ignores third-party peers outside this release', () => {
		expect(
			checkPackagePeerCompatibility([
				{ name: '@getstrata/core', version: '2.0.1' },
				{
					name: '@getstrata/cli',
					version: '2.0.1',
					peerDependencies: { '@getstrata/core': '^2.0.0', typescript: '^5.9.0' },
				},
			]),
		).toEqual([]);
	});
});
