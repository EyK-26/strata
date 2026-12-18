import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const prePush = readFileSync('scripts/pre-push.sh', 'utf8');

const rootScripts = (
	JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }
).scripts;

/** The package.json files whose built dist/ the export check reads. */
const checkedPackages = [
	...readFileSync('scripts/verify-export-types.ts', 'utf8').matchAll(
		/'(packages\/[^']+\/package\.json)'/g,
	),
].map((match) => match[1] ?? '');

/** The build:* scripts the hook runs, directly or through its loop over package names. */
function hookBuilds(): Set<string> {
	const builds = new Set<string>();

	for (const [, name] of prePush.matchAll(/bun run "?build:([a-z-]+)"?/g)) {
		builds.add(`build:${name}`);
	}

	if (prePush.includes('bun run "build:$package"')) {
		const loop = /for package in ([a-z -]+); do/.exec(prePush);

		for (const name of loop?.[1]?.split(' ') ?? []) {
			builds.add(`build:${name}`);
		}
	}

	return builds;
}

test('the export check reads at least the core, bootstrap and CLI packages', () => {
	expect(checkedPackages).toEqual([
		'packages/strata-core/package.json',
		'packages/strata-bootstrap/package.json',
		'packages/strata-cli/package.json',
	]);
});

test('the pre-push hook builds every package whose dist/ the export check reads', () => {
	const builds = hookBuilds();

	for (const path of checkedPackages) {
		const { name } = JSON.parse(readFileSync(path, 'utf8')) as { name: string };

		const script = Object.keys(rootScripts).find(
			(key) => rootScripts[key] === `bun run --filter ${name} build`,
		);

		expect({ name, script, built: script !== undefined && builds.has(script) }).toEqual({
			name,
			script,
			built: true,
		});
	}
});

test('the hook builds before it checks the built exports', () => {
	const lastBuild = Math.max(
		prePush.lastIndexOf('bun run "build:$package"'),
		prePush.lastIndexOf('bun run build:'),
	);

	expect(lastBuild).toBeGreaterThan(-1);
	expect(prePush.indexOf('bun run verify:exports:built')).toBeGreaterThan(lastBuild);
});
