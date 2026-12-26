import assert from 'node:assert/strict';

export function parseOptions([output, ...args]: string[]) {
	assert(
		output && !output.startsWith('-'),
		'Usage: bun scripts/bench-commerce.ts OUTPUT.jsonl --base=COMMIT [--quick] [--shop-only] [--fixed-source] [--wire=MS | --redis-control=FRAMEWORK.tgz]',
	);
	const values = new Map<string, string | undefined>();

	for (const arg of args) {
		const [key, value] = arg.split(/=(.*)/s, 2);

		assert(key && !values.has(key), `Invalid or repeated benchmark option: ${arg}`);

		if (['--quick', '--shop-only', '--fixed-source'].includes(key)) {
			assert(value === undefined, `Unexpected option value: ${arg}`);
		} else {
			assert(
				['--base', '--wire', '--redis-control'].includes(key) && value,
				`Invalid benchmark option: ${arg}`,
			);
		}

		values.set(key, value);
	}

	const base = values.get('--base');

	assert(base, 'Name the commit to compare the working tree with: --base=COMMIT');
	const redisControl = values.get('--redis-control');

	assert(
		!redisControl || redisControl.endsWith('.tgz'),
		'Redis control must be a framework tarball',
	);
	const wireInput = values.get('--wire');

	const wire = wireInput === undefined ? null : Number(wireInput);

	assert(
		wire === null || (/^[0-9]+$/.test(wireInput ?? '') && Number.isSafeInteger(wire)),
		'Wire delay must be a nonnegative integer',
	);
	const fixed = Boolean(redisControl) || values.has('--fixed-source');

	const quick = values.has('--quick');

	const shopOnly = values.has('--shop-only');

	assert(!redisControl || (wire === null && !shopOnly), 'Redis control has its own workloads');

	return { output, base, quick, shopOnly, fixed, wire, redisControl };
}
