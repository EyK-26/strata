/**
 * The repository CLI's `new` contract copies create-strata's options, which the starter does not
 * export as a list. These tests keep the copy equal to what the starter's parser and help accept.
 */
import { expect, test } from 'bun:test';

import { parseCreateStrataArgs, usage } from '../../../packages/strata-starter/src/parseArgs';
import { contracts } from '../../../src/cli/register';

const contract = contracts.new;

/** Options only the in-place `new` (no project name) reads; the starter never sees them. */
const IN_PLACE = ['--template', '--env'];

/** Removed options the starter still recognises to explain their removal. */
const REMOVED = ['--database', '--auth', '--no-mfa', '--no-email-verification'];

function starterError(args: string[]): string | undefined {
	try {
		parseCreateStrataArgs(args);

		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

test('every option the repository accepts for new reaches a starter option', () => {
	expect(contract).toBeDefined();
	const flags = contract?.flags ?? [];

	const values = (contract?.values ?? []).filter((option) => !IN_PLACE.includes(option));

	for (const flag of flags) {
		const error = starterError([flag]);

		if (REMOVED.includes(flag)) {
			expect(error, flag).toContain('removed');
		} else {
			expect(error, flag).toBeUndefined();
		}
	}

	for (const option of values) {
		const error = starterError([`${option}=x`]);

		expect(error ?? '', option).not.toContain('Unknown option');
		expect(error, option).toBeDefined();
	}

	expect(starterError(['--not-an-option'])).toContain('Unknown option --not-an-option');
});

test('every option create-strata documents is accepted by the repository new command', () => {
	const documented = new Set(
		[...usage().matchAll(/(?<![\w-])(--?[a-z][a-z-]*)/g)].map(([, option]) => option ?? ''),
	);

	documented.delete('--help');
	documented.delete('-h');
	expect(documented.size).toBeGreaterThan(20);

	const accepted = new Set([...(contract?.flags ?? []), ...(contract?.values ?? [])]);

	expect([...documented].filter((option) => !accepted.has(option))).toEqual([]);
	expect([...accepted].filter((option) => REMOVED.includes(option)).sort()).toEqual(
		[...REMOVED].sort(),
	);
});
