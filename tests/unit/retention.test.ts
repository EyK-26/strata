import { expect, test } from 'bun:test';

import { pruneRows, pruningRules } from '#bootstrap/retention';

const everything = { accounts: true, billing: true, webhooks: true };

/** A database that holds `rows` of one table and removes at most a batch per statement. */
function pruning(rows: Record<string, number>, allowed = Number.POSITIVE_INFINITY) {
	const log: string[] = [];

	const tables = Object.keys(rows);

	const rules = pruningRules(everything, {})
		.records.concat(pruningRules(everything, {}).credentials)
		.filter(({ table }) => tables.includes(table));

	let batches = 0;

	const run = () =>
		pruneRows(rules, {
			envelope: { kind: 'command' },
			check: async () => {
				if (++batches > allowed) {
					throw new Error('Lease lost.');
				}
			},
			invoke: (async (_envelope: unknown, work: (ports: unknown) => unknown) =>
				work({
					database: {
						async transaction(inTransaction: (database: unknown) => unknown) {
							log.push('begin');

							const result = await inTransaction({
								async execute({ text }: { text: string }) {
									const table = tables.find((name) => text.includes(`FROM ${name} `)) ?? '';

									const removed = Math.min(rows[table] ?? 0, 1_000);

									rows[table] = (rows[table] ?? 0) - removed;
									log.push(`${table}:${removed}`);

									return Array.from({ length: removed });
								},
							});

							log.push('commit');

							return result;
						},
					},
				})) as never,
		});

	return { log, rows, run };
}

test('every row goes, one transaction per batch, until a batch is not full', async () => {
	const { log, run } = pruning({ failed_job: 2_500, sessions: 1_000 });

	expect(await run()).toEqual([
		{ table: 'failed_job', count: 2_500 },
		{ table: 'sessions', count: 1_000 },
	]);
	expect(log).toEqual(
		['failed_job:1000', 'failed_job:1000', 'failed_job:500', 'sessions:1000', 'sessions:0'].flatMap(
			(batch) => ['begin', batch, 'commit'],
		),
	);
});

test('a run stopped between batches keeps what it deleted and says how much', async () => {
	const { rows, run } = pruning({ failed_job: 2_500, sessions: 10 }, 2);

	await expect(run()).rejects.toThrow(
		'Pruning stopped at failed_job. Already deleted: 2000 from failed_job.',
	);
	expect(rows).toEqual({ failed_job: 500, sessions: 10 });
});

test('a run that deleted nothing fails with the failure itself', async () => {
	await expect(pruning({ sessions: 10 }, 0).run()).rejects.toThrow(/^Lease lost\.$/);
});

test('an application prunes the tables of what it has switched on', () => {
	const tables = (selection: Parameters<typeof pruningRules>[0]) => {
		const { credentials, records } = pruningRules(selection, {});

		return [...credentials, ...records].map(({ table }) => table);
	};

	expect(tables({ accounts: false, billing: false, webhooks: false })).toEqual([
		'strata_outbox_event',
		'failed_job',
	]);
	expect(tables(everything)).toEqual([
		'auth_one_time_tokens',
		'sessions',
		'api_tokens',
		'auth_passkey_challenges',
		'strata_outbox_event',
		'failed_job',
		'stripe_webhook_event',
		'webhook_deliveries',
	]);
});

test('RETENTION_DAYS is at least 7, and webhook deliveries are kept a day longer', () => {
	const ages = (RETENTION_DAYS?: string) =>
		pruningRules(everything, { RETENTION_DAYS }).records.map(({ params }) => params[0]);

	expect(ages()).toEqual([90, 90, 90, 91]);
	expect(ages('7')).toEqual([7, 7, 7, 8]);

	for (const days of ['6', '0', '-1', '7.5', 'forever']) {
		expect(() => ages(days)).toThrow('RETENTION_DAYS');
	}
});
