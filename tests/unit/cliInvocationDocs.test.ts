import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');

/** Files that tell people, coding agents and generated apps how to run the CLI. */
const SOURCES = [
	'README.md',
	'CLAUDE.md',
	'docs/**/*.md',
	'packages/*/README.md',
	'packages/*/src/**/*.ts',
	'src/**/*.ts',
	'templates/**/*',
	'scripts/**/*',
	'tests/e2e/**/*.ts',
];

/**
 * Before `bun install`, `bunx strata` (also `bun x strata`, `npx strata`) downloads and runs
 * the unrelated npm package `strata`. `bun strata` resolves only the application's own
 * binary and fails safely without it.
 */
const UNSAFE_INVOCATION = /\b(?:bunx|bun\s+x|npx)\s+strata(?![\w-])/;

describe('CLI invocation in documentation and generators', () => {
	test('never runs the CLI through bunx', async () => {
		const offenders: string[] = [];

		for (const pattern of SOURCES) {
			for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
				// The upgrade guide names the old command to tell people to replace it.
				if (file === 'docs/UPGRADING.md') {
					continue;
				}

				if (UNSAFE_INVOCATION.test(await Bun.file(join(ROOT, file)).text())) {
					offenders.push(file);
				}
			}
		}

		expect(offenders).toEqual([]);
	});
});
