import { expect, test } from 'bun:test';

import { decide } from '../../packages/create-strata/src/decisions.ts';
import { renderPackageJson } from '../../packages/create-strata/src/renderProjectMetadata';

const manifests = [
	'package.json',
	'packages/strata-framework/package.json',
	'packages/create-strata/package.json',
];

test('published package requirements reject Bun 1.4.5 and allow 1.5.0 plus future 1.5 releases', async () => {
	const inputs = await Promise.all(
		manifests.map(async (path) => ({
			path,
			manifest: await Bun.file(new URL(`../../${path}`, import.meta.url)).json(),
		})),
	);

	for (const { path, manifest } of inputs) {
		expect(Bun.semver.satisfies('1.4.5', manifest.engines.bun), path).toBe(false);
		expect(Bun.semver.satisfies('1.5.0', manifest.engines.bun), path).toBe(true);
		expect(Bun.semver.satisfies('1.5.999', manifest.engines.bun), path).toBe(true);

		if (manifest.devDependencies?.['@types/bun']) {
			expect(Bun.semver.satisfies('1.4.5', manifest.devDependencies['@types/bun']), path).toBe(
				false,
			);
			expect(Bun.semver.satisfies('1.5.0', manifest.devDependencies['@types/bun']), path).toBe(
				true,
			);
			expect(Bun.semver.satisfies('1.4.5', manifest.overrides['bun-types']), path).toBe(false);
			expect(Bun.semver.satisfies('1.5.0', manifest.overrides['bun-types']), path).toBe(true);
		}
	}
});

test('generated applications require Bun 1.5.0 for their formatter and matching type packages', () => {
	const manifest = JSON.parse(renderPackageJson('runtime-policy', decide({})));

	expect(manifest.scripts.format).toBe('bun fmt');
	expect(manifest.scripts['format:check']).toBe('bun fmt --check');
	for (const range of [
		manifest.engines.bun,
		manifest.devDependencies['@types/bun'],
		manifest.overrides['bun-types'],
	]) {
		for (const version of ['1.4.5', '1.4.999']) {
			expect(Bun.semver.satisfies(version, range)).toBe(false);
		}

		for (const version of ['1.5.0', '1.5.999']) {
			expect(Bun.semver.satisfies(version, range)).toBe(true);
		}
	}

	// The runtime is a minimum; its types stay on the pinned minor, never advertising newer APIs.
	expect(Bun.semver.satisfies('1.6.0', manifest.engines.bun)).toBe(true);
	expect(Bun.semver.satisfies('1.6.0', manifest.devDependencies['@types/bun'])).toBe(false);
	expect(Bun.semver.satisfies('1.6.0', manifest.overrides['bun-types'])).toBe(false);
});

test('the qualified repository runtime and framework Docker stages use the same supported patch', async () => {
	const version = (await Bun.file(new URL('../../.bun-version', import.meta.url)).text()).trim();

	expect(Bun.semver.satisfies(version, '>=1.5.0')).toBe(true);
	expect((await Bun.file(new URL('../../package.json', import.meta.url)).json()).engines.bun).toBe(
		`>=${version}`,
	);
	const docker = await Bun.file(new URL('../../Dockerfile', import.meta.url)).text();

	const stages = [...docker.matchAll(/^FROM oven\/bun:([^\s]+) /gm)].map((match) => match[1]);

	expect(stages).toHaveLength(2);
	expect(stages.every((stage) => stage === version)).toBe(true);
});
