import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { copyApplicationConfig } from '#core/config/configSnapshot';

test('plain data copies are deeply frozen and detached', () => {
	const source = { id: 42, tags: ['a'], nested: { region: 'eu' } };

	const copied = copyApplicationConfig(source);

	expect(copied).toEqual(source);
	expect(copied).not.toBe(source);
	expect(Object.isFrozen(copied)).toBe(true);
	expect(Object.isFrozen(copied.tags)).toBe(true);
	expect(Object.isFrozen(copied.nested)).toBe(true);
});

test('exotic, cyclic, sparse, hidden and accessor data is rejected without evaluating getters', () => {
	let reads = 0;

	const cycle: Record<string, unknown> = {};

	cycle.self = cycle;
	const accessor = Object.defineProperty({}, 'secret', {
		enumerable: true,
		get() {
			reads++;
			throw new Error('getter executed');
		},
	});

	const invalid: unknown[] = [
		new Map(),
		new Date(),
		cycle,
		accessor,
		{ missing: undefined },
		{ infinite: Infinity },
		{ sparse: Array(2) },
		Object.create({ inherited: true }),
		Object.defineProperty({}, 'hidden', { value: true }),
		{ [Symbol('hidden')]: true },
	];

	for (const value of invalid) {
		assert.throws(() => copyApplicationConfig(value));
	}

	assert.equal(reads, 0);
});

test('an array whose extra key masks a hole is rejected', () => {
	const sparse = Object.assign(new Array<string>(1), { extra: 'value' });

	expect(() => copyApplicationConfig({ sparse })).toThrow(
		'Application config arrays must be dense.',
	);
});
