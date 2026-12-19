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

test('the export check reads at least the core, bootstrap and CLI packages', () => {
	expect(checkedPackages).toEqual([
		'packages/strata-core/package.json',
		'packages/strata-bootstrap/package.json',
		'packages/strata-cli/package.json',
	]);
});

test('the hook builds every package whose dist/ the export check reads', () => {
	expect(prePush).toContain('bun run build:packages');

	for (const path of checkedPackages) {
		const { name } = JSON.parse(readFileSync(path, 'utf8')) as { name: string };

		const script = Object.keys(rootScripts).find(
			(key) => rootScripts[key] === `bun run --filter ${name} build`,
		);

		expect({
			name,
			inBuildPackages: rootScripts['build:packages']?.includes(`bun run ${script}`),
		}).toEqual({
			name,
			inBuildPackages: true,
		});
	}
});

test('the hook builds before it checks the built exports', () => {
	const build = prePush.indexOf('bun run build:packages');

	expect(build).toBeGreaterThan(-1);
	expect(prePush.indexOf('bun run verify:exports:built')).toBeGreaterThan(build);
});

test('the hook runs only checks that need no services', () => {
	const commands = [...prePush.matchAll(/^bun run ([a-z:-]+)/gm)].map((match) => match[1]);

	expect(commands).toEqual(['validate:static', 'test:tooling', 'verify:exports:built', 'unit']);
	expect(prePush).not.toContain('docker');
});

test('the hook drops the Git variables it inherits before running any check', () => {
	const unset = prePush.indexOf('unset $(git rev-parse --local-env-vars)');

	expect(unset).toBeGreaterThan(-1);
	expect(prePush.indexOf('bun run ')).toBeGreaterThan(unset);
});
