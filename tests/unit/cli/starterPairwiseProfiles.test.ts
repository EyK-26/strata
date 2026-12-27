import { describe, expect, test } from 'bun:test';

import { decide } from '../../../packages/create-strata/src/decisions.ts';
import type { Flags } from '../../../packages/create-strata/src/flags.ts';
import { createStarterPairwiseInventory } from '../../helpers/starterPairwiseProfiles';

// Deliberately independent of the generator's dimension list and completion logic.
const axes: Record<string, readonly (string | boolean)[]> = {
	frontend: ['react', 'api'],
	tenancy: ['none', 'rls'],
	cache: ['array', 'redis'],
	queue: ['sync', 'redis'],
	mail: ['log', 'smtp'],
	'api-tokens': [false, true],
	scim: [false, true],
	metrics: [false, true],
	github: [false, true],
	oidc: [false, true],
	billing: [false, true],
	webhooks: [false, true],
	passkeys: [false, true],
};

type Value = string | boolean;

const entries = Object.entries(axes);

const key = (a: string, av: Value, b: string, bv: Value) =>
	JSON.stringify([
		[a, av],
		[b, bv],
	]);

function valueAt(flags: Flags, axis: string): Value {
	const value: unknown = Reflect.get(flags, axis);

	if (typeof value !== 'string' && typeof value !== 'boolean') {
		throw new Error(`Invalid profile ${axis}`);
	}

	return value;
}

function unsupportedPair(a: string, av: Value, b: string, bv: Value): boolean {
	const chosen: Record<string, Value> = { [a]: av, [b]: bv };

	// The browser sign-ins need the React pages.
	return chosen.frontend === 'api' && (chosen.github === true || chosen.oidc === true);
}

const inventory = createStarterPairwiseInventory();

describe('starter constrained pairwise planning inventory', () => {
	test('contains every declared starter axis/toggle and every supported value-pair', () => {
		expect(
			Object.fromEntries(inventory.dimensions.map(({ key, values }) => [key, values])),
		).toEqual(axes);
		const covered = new Set<string>();

		for (const profile of inventory.profiles) {
			expect(() => decide(profile.flags)).not.toThrow();
			for (let left = 0; left < entries.length; left++) {
				for (let right = left + 1; right < entries.length; right++) {
					const [a] = entries[left] as [string, readonly Value[]];

					const [b] = entries[right] as [string, readonly Value[]];

					covered.add(key(a, valueAt(profile.flags, a), b, valueAt(profile.flags, b)));
				}
			}
		}

		const feasible = new Set<string>();

		const impossible = new Set<string>();

		for (let left = 0; left < entries.length; left++) {
			for (let right = left + 1; right < entries.length; right++) {
				const [a, avs] = entries[left] as [string, readonly Value[]];

				const [b, bvs] = entries[right] as [string, readonly Value[]];

				for (const av of avs) {
					for (const bv of bvs) {
						(unsupportedPair(a, av, b, bv) ? impossible : feasible).add(key(a, av, b, bv));
					}
				}
			}
		}

		expect(covered).toEqual(feasible);
		expect(
			new Set(
				inventory.unsupportedPairs.map(({ pair }) =>
					key(pair[0].dimension, pair[0].value, pair[1].dimension, pair[1].value),
				),
			),
		).toEqual(impossible);
		expect({
			total: inventory.totalPairs,
			feasible: inventory.feasiblePairs,
			covered: inventory.coveredPairs,
			impossible: impossible.size,
		}).toEqual({ total: 312, feasible: 310, covered: 310, impossible: 2 });
		for (const [axis, values] of entries) {
			expect(new Set(inventory.profiles.map(({ flags }) => valueAt(flags, axis)))).toEqual(
				new Set(values),
			);
		}
	});

	test('impossible pair examples are refused and carry explanations', () => {
		for (const { pair, reasons } of inventory.unsupportedPairs) {
			const flags = Object.fromEntries(pair.map(({ dimension, value }) => [dimension, value]));

			expect(reasons.length).toBeGreaterThan(0);
			expect(() => decide(flags)).toThrow('signs browsers in on the React pages');
		}
	});

	test('retains explicit high-risk seeds and deterministic case count/digest', () => {
		expect(
			inventory.profiles.filter(({ source }) => source === 'risk-seed').map(({ name }) => name),
		).toEqual([
			'rls-cookie-all-extras',
			'rls-api-token-local',
			'rls-react-combined-redis-smtp',
			'cookie-rls-sso',
		]);
		expect(inventory.profiles).toHaveLength(10);
		expect(
			new Bun.CryptoHasher('sha256').update(JSON.stringify(inventory.profiles)).digest('hex'),
		).toBe('e437ebe7bf8cc417c1b779f6170beaf5c7232682cc865133e432111a0dc6e638');
		expect(createStarterPairwiseInventory()).toEqual(inventory);
		expect(inventory.kind).toBe('compiler-valid-planning-inventory');
	});
});
