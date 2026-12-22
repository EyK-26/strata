import assert from 'node:assert/strict';

import { parseStableVersion } from './stable-version';

export const defaultBaseline = '14.1.0';

const comparisons = ['application', 'explicit', 'selection', 'same-version'] as const;

type Comparison = (typeof comparisons)[number];

export function parseOptions([output, ...args]: string[]) {
	assert(
		output && !output.startsWith('-'),
		'Usage: bun scripts/bench-commerce.ts OUTPUT.jsonl [--baseline=VERSION] [--comparison=application|explicit|selection|same-version] [--quick] [--shop-only] [--fixed-source] [--wire=MS | --redis-control=CORE.tgz]',
	);
	const values = new Map<string, string | undefined>();

	for (const arg of args) {
		const [key, value] = arg.split(/=(.*)/s, 2);

		assert(key && !values.has(key), `Invalid or repeated benchmark option: ${arg}`);

		if (['--quick', '--shop-only', '--fixed-source'].includes(key)) {
			assert(value === undefined, `Unexpected option value: ${arg}`);
		} else {
			assert(
				['--baseline', '--comparison', '--wire', '--redis-control'].includes(key) && value,
				`Invalid benchmark option: ${arg}`,
			);
		}

		values.set(key, value);
	}

	const baseline = values.get('--baseline') ?? defaultBaseline;

	assert(parseStableVersion(baseline), 'Baseline must be an exact stable release version');
	const redisControl = values.get('--redis-control');

	assert(!redisControl || redisControl.endsWith('.tgz'), 'Redis control must be a core tarball');
	const wireInput = values.get('--wire');

	const wire = wireInput === undefined ? null : Number(wireInput);

	assert(
		wire === null || (/^[0-9]+$/.test(wireInput ?? '') && Number.isSafeInteger(wire)),
		'Wire delay must be a nonnegative integer',
	);
	const fixed = Boolean(redisControl) || values.has('--fixed-source');

	const quick = values.has('--quick');

	const shopOnly = values.has('--shop-only');

	const requested = values.get('--comparison') ?? (fixed ? 'explicit' : 'application');

	const comparison = comparisons.find((mode) => mode === requested);

	assert(comparison, `Unknown comparison: ${requested}`);
	assert(!redisControl || (wire === null && !shopOnly), 'Redis control has its own workloads');
	assert(
		!fixed || comparison === 'explicit',
		'Fixed generated source requires the explicit comparison',
	);

	return { output, baseline, comparison, quick, shopOnly, fixed, wire, redisControl };
}

export function comparisonSides(comparison: Comparison, fixed: boolean) {
	return (['A', 'B'] as const).map((side) => {
		const packaged = side === 'B' ? comparison !== 'same-version' : comparison === 'selection';

		return {
			side,
			packaged,
			candidateGenerator: packaged && !fixed,
			modelApi:
				side === 'B' && ['application', 'selection'].includes(comparison) ? 'static' : 'explicit',
		};
	});
}
