import { expect, test } from 'bun:test';

import {
	cleanupIsolatedPostgres,
	type IsolatedPostgres,
	startIsolatedPostgresApplication,
	withIsolatedPostgresSetup,
} from '../helpers/isolatedPostgres';

function receipt(name: string, drop: () => Promise<void>): IsolatedPostgres {
	return { name, url: 'postgres://fixture/unused_test', drop };
}

for (const primary of [undefined, null, false, 0, '', new Error('startup primary')]) {
	test(`startup cleanup preserves the exact ${String(primary)} failure`, async () => {
		const dropped: string[] = [];

		const databases = ['first', 'second'].map((name) =>
			receipt(name, async () => {
				dropped.push(name);
			}),
		);

		const application = {
			async start() {
				throw primary;
			},
		};

		const observed = await startIsolatedPostgresApplication(application, databases).then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error }),
		);

		expect(observed).toEqual({ ok: false, error: primary });

		if (!observed.ok) {
			expect(observed.error).toBe(primary);
		}

		expect(dropped).toEqual(['first', 'second']);
	});
}

test('cleanup waits for every receipt and reports primary before all cleanup failures', async () => {
	const primary = new Error('setup primary');

	const cleanup = new Error('cleanup failure');

	const entered = Promise.withResolvers<void>();

	const release = Promise.withResolvers<void>();

	const dropped: string[] = [];

	const databases = [
		receipt('first', () => {
			throw cleanup;
		}),
		receipt('second', async () => {
			entered.resolve();
			await release.promise;
			dropped.push('second');
		}),
	];

	const result = cleanupIsolatedPostgres(databases, { error: primary }).catch(
		(error: unknown) => error,
	);

	try {
		await entered.promise;
		expect(dropped).toEqual([]);
		release.resolve();
		const observed = await result;

		expect(observed).toBeInstanceOf(AggregateError);

		if (!(observed instanceof AggregateError)) {
			throw new Error('Expected joined cleanup failures.');
		}

		expect(observed.errors).toEqual([primary, cleanup]);
		expect(dropped).toEqual(['second']);
	} finally {
		release.resolve();
		await result;
	}
});

test('successful startup hands receipts to the application without premature drops', async () => {
	let drops = 0;

	const database = receipt('owned', async () => {
		drops++;
	});

	await startIsolatedPostgresApplication({ async start() {} }, [database]);
	expect(drops).toBe(0);
	await cleanupIsolatedPostgres([database]);
	expect(drops).toBe(1);
});

test('a setup factory preserves results on handoff and cleans rejected construction', async () => {
	const failure = new Error('construction failed');

	let drops = 0;

	const database = receipt('factory', async () => {
		drops++;
	});

	const value = {};

	expect(await withIsolatedPostgresSetup([database], () => value)).toBe(value);
	expect(drops).toBe(0);
	await expect(
		withIsolatedPostgresSetup([database], () => {
			throw failure;
		}),
	).rejects.toBe(failure);
	expect(drops).toBe(1);
});

test('cleanup-only failures retain their identity', async () => {
	const failure = new Error('drop failed');

	await expect(
		cleanupIsolatedPostgres([
			receipt('failed', async () => {
				throw failure;
			}),
		]),
	).rejects.toBe(failure);
});
