import { expect, test } from 'bun:test';
import { join } from 'node:path';

const repository = join(import.meta.dir, '..', '..');

const PROBE = 'tests/fixtures/requestBudgetProbe.ts';

const FLAGS = { BUN_JSC_useJIT: '0', BUN_JSC_useGC: '0' };

/**
 * What one request allocates, measured by the probe, which builds the Request and drives the
 * transport entry, the response middleware and the handler. The counts repeat exactly, so a
 * change in either direction is recorded here in the commit that causes it.
 */
const EXPECTED = {
	read: { functions: 39, objects: 34, promises: 14, storeRuns: 7 },
	business: { functions: 137, objects: 97, promises: 26, storeRuns: 15 },
	signedIn: { functions: 233, objects: 188, promises: 39, storeRuns: 21 },
	echo: { functions: 158, objects: 111, promises: 32, storeRuns: 15 },
};

test('a request keeps its recorded allocations and opens no database connection', async () => {
	const child = Bun.spawn([process.execPath, PROBE], {
		cwd: repository,
		env: { PATH: process.env.PATH, ...FLAGS },
		stdout: 'pipe',
		stderr: 'pipe',
	});

	const [output, errors, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);

	expect(errors).toBe('');
	expect(code).toBe(0);
	const measured: { requests: Record<string, Record<string, number>>; acquisitions: number } =
		JSON.parse(output);

	const command = `${Object.entries(FLAGS)
		.map(([name, value]) => `${name}=${value}`)
		.join(' ')} bun ${PROBE}`;

	const report = `Measured:\n${JSON.stringify(measured.requests, null, '\t')}\nRe-measure with \`${command}\` and record the numbers in EXPECTED.`;

	// A count of zero or less means collection ran or nothing was measured.
	const implausible = Object.values(measured.requests)
		.flatMap((counts) => Object.values(counts))
		.filter((count) => !(count > 0));

	expect(implausible, report).toEqual([]);
	expect(measured.requests, report).toEqual(EXPECTED);
	expect(measured.acquisitions).toBe(0);
}, 60_000);
