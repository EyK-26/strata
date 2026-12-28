/** The profiles of the matrix that `scripts/verify-starter-pairwise.ts` runs. */

import { decide } from '../../packages/create-strata/src/decisions.ts';
import { FLAGS, type Flags } from '../../packages/create-strata/src/flags.ts';

type Value = string | boolean;

type Selection = Readonly<Record<string, Value>>;

export type Dimension = Readonly<{ key: string; values: readonly Value[] }>;

const switches = [
	'api-tokens',
	'scim',
	'metrics',
	'github',
	'oidc',
	'billing',
	'webhooks',
	'passkeys',
] as const;

const choices = ['frontend', 'workspaces', 'cache', 'queue', 'mail'] as const;

export const starterPairwiseDimensions: readonly Dimension[] = Object.freeze(
	[
		...choices.map((key) => {
			const flag = FLAGS[key];

			return { key, values: 'values' in flag ? flag.values : [false, true] };
		}),
		...switches.map((key) => ({ key, values: [false, true] })),
	].map((dimension) =>
		Object.freeze({ ...dimension, values: Object.freeze([...dimension.values]) }),
	),
);

export type Assignment = Readonly<{ dimension: string; value: Value }>;

export type Pair = readonly [Assignment, Assignment];

export type InventoryProfile = Readonly<{
	name: string;
	source: 'risk-seed' | 'pairwise';
	flags: Flags;
}>;

export type UnsupportedPair = Readonly<{ pair: Pair; reasons: readonly string[] }>;

export type StarterPairwiseInventory = Readonly<{
	profiles: readonly InventoryProfile[];
	dimensions: readonly Dimension[];
	feasiblePairs: number;
	coveredPairs: number;
	unsupportedPairs: readonly UnsupportedPair[];
	totalPairs: number;
}>;

export function starterPairKey(pair: Pair): string {
	return JSON.stringify(pair.map(({ dimension, value }) => [dimension, value]));
}

function pairsFor(input: Selection): Pair[] {
	const pairs: Pair[] = [];

	for (let left = 0; left < starterPairwiseDimensions.length; left++) {
		for (let right = left + 1; right < starterPairwiseDimensions.length; right++) {
			const a = starterPairwiseDimensions[left];

			const b = starterPairwiseDimensions[right];

			if (!a || !b) {
				throw new Error('Missing inventory dimension.');
			}

			pairs.push([
				{ dimension: a.key, value: input[a.key] as Value },
				{ dimension: b.key, value: input[b.key] as Value },
			]);
		}
	}

	return pairs;
}

function valid(input: Selection): boolean {
	try {
		decide(input);

		return true;
	} catch {
		return false;
	}
}

const defaults: Selection = Object.freeze(
	Object.fromEntries(starterPairwiseDimensions.map(({ key, values }) => [key, values[0] as Value])),
);

/** Explicit security/adapter intersections retained even when pairwise coverage could omit them. */
export const starterHighRiskSeeds = Object.freeze([
	{
		name: 'rls-cookie-all-extras',
		overrides: {
			workspaces: true,
			cache: 'redis',
			queue: 'redis',
			mail: 'smtp',
			...Object.fromEntries(
				switches.filter((key) => key !== 'api-tokens').map((key) => [key, true]),
			),
		},
	},
	{
		name: 'rls-api-token-local',
		overrides: { workspaces: true, frontend: 'api' },
	},
	{
		name: 'rls-react-combined-redis-smtp',
		overrides: {
			workspaces: true,
			'api-tokens': true,
			cache: 'redis',
			queue: 'redis',
			mail: 'smtp',
			billing: true,
			webhooks: true,
		},
	},
	{
		name: 'cookie-rls-sso',
		overrides: { workspaces: true, github: true, oidc: true },
	},
	{
		name: 'rls-cookie-token-all-extras',
		overrides: {
			workspaces: true,
			'api-tokens': true,
			scim: true,
			metrics: true,
			github: true,
			oidc: true,
			billing: true,
			webhooks: true,
		},
	},
	{
		name: 'react-token-redis-smtp',
		overrides: {
			'api-tokens': true,
			cache: 'redis',
			queue: 'redis',
			mail: 'smtp',
			registration: true,
		},
	},
	{
		name: 'api-redis',
		overrides: { frontend: 'api', cache: 'redis', queue: 'redis', registration: true },
	},
] as const);

/** Applications that gain capabilities after generation, through `strata install`. */
export const starterInstallProfiles: readonly Readonly<{
	name: string;
	flags: Flags;
	installers: readonly string[];
}>[] = [
	{
		name: 'installed-enterprise-sign-in',
		flags: { workspaces: true },
		installers: ['api-tokens', 'oidc', 'saml', 'scim'],
	},
	{
		name: 'installed-passkeys',
		flags: { workspaces: true, 'api-tokens': true },
		installers: ['passkeys'],
	},
];

/**
 * The only constraints depend on the frontend, so each fixed pair has at most two completions.
 * The refusal of `decide` is authoritative; no full Cartesian profile set is built.
 */
function completions(fixed: Selection): { candidates: Record<string, Value>[]; reasons: string[] } {
	const candidates: Record<string, Value>[] = [];

	const reasons = new Set<string>();

	for (const frontend of fixed.frontend === undefined ? FLAGS.frontend.values : [fixed.frontend]) {
		const candidate: Record<string, Value> = { ...defaults, ...fixed, frontend };

		try {
			decide(candidate);
			candidates.push(candidate);
		} catch (error) {
			reasons.add(error instanceof Error ? error.message : String(error));
		}
	}

	return { candidates, reasons: [...reasons].sort() };
}

export function createStarterPairwiseInventory(): StarterPairwiseInventory {
	const feasible = new Map<string, Pair>();

	const unsupported: UnsupportedPair[] = [];

	let totalPairs = 0;

	for (let left = 0; left < starterPairwiseDimensions.length; left++) {
		for (let right = left + 1; right < starterPairwiseDimensions.length; right++) {
			const a = starterPairwiseDimensions[left];

			const b = starterPairwiseDimensions[right];

			if (!a || !b) {
				throw new Error('Missing inventory dimension.');
			}

			for (const av of a.values) {
				for (const bv of b.values) {
					const pair: Pair = [
						{ dimension: a.key, value: av },
						{ dimension: b.key, value: bv },
					];

					totalPairs++;
					const completed = completions({ [a.key]: av, [b.key]: bv });

					if (completed.candidates.length) {
						feasible.set(starterPairKey(pair), pair);
					} else {
						unsupported.push({ pair, reasons: completed.reasons });
					}
				}
			}
		}
	}

	const uncovered = new Set(feasible.keys());

	const profiles: InventoryProfile[] = [];

	const cover = (chosen: Selection, name: string, source: InventoryProfile['source']) => {
		decide(chosen);
		profiles.push({ name, source, flags: Object.freeze({ ...chosen }) });
		for (const pair of pairsFor(chosen)) {
			uncovered.delete(starterPairKey(pair));
		}
	};

	for (const seed of starterHighRiskSeeds) {
		cover({ ...defaults, ...seed.overrides }, seed.name, 'risk-seed');
	}

	const score = (candidate: Selection) =>
		pairsFor(candidate).reduce(
			(count, pair) => count + Number(uncovered.has(starterPairKey(pair))),
			0,
		);

	while (uncovered.size) {
		const key = uncovered.values().next().value;

		const pair = key === undefined ? undefined : feasible.get(key);

		if (!pair) {
			throw new Error('Missing uncovered pair.');
		}

		const fixed = Object.fromEntries(pair.map(({ dimension, value }) => [dimension, value]));

		const candidates = completions(fixed).candidates;

		let best: Selection | undefined;

		let bestScore = -1;

		for (const candidate of candidates) {
			for (const dimension of starterPairwiseDimensions) {
				if (Object.hasOwn(fixed, dimension.key)) {
					continue;
				}

				let chosen = candidate[dimension.key] as Value;

				let chosenScore = score(candidate);

				for (const value of dimension.values) {
					const option = { ...candidate, [dimension.key]: value };

					if (!valid(option)) {
						continue;
					}

					const nextScore = score(option);

					if (nextScore > chosenScore) {
						chosen = value;
						chosenScore = nextScore;
					}
				}

				candidate[dimension.key] = chosen;
			}

			const candidateScore = score(candidate);

			if (candidateScore > bestScore) {
				best = candidate;
				bestScore = candidateScore;
			}
		}

		if (!best || bestScore <= 0) {
			throw new Error('Pairwise inventory failed to make progress.');
		}

		cover(
			best,
			`pairwise-${String(profiles.length - starterHighRiskSeeds.length + 1).padStart(3, '0')}`,
			'pairwise',
		);
	}

	return {
		profiles,
		dimensions: starterPairwiseDimensions,
		feasiblePairs: feasible.size,
		coveredPairs: feasible.size - uncovered.size,
		unsupportedPairs: unsupported,
		totalPairs,
	};
}
