import { expect, test } from 'bun:test';

import { createAuthCredentialPruner } from '#bootstrap/authCredentialPruning';
import type { ScheduledTaskContext } from '#core/scheduler/schedule';

/** A database that removes `expired` rows, at most a batch per statement. */
function pruning(expired: number[], ownedBatches = Number.POSITIVE_INFINITY) {
	const log: string[] = [];

	let owned = 0;

	let table = 0;

	const prune = createAuthCredentialPruner({
		tables: ['sessions', 'api_tokens'],
		invoke: (async (_options: unknown, work: (ports: unknown) => unknown) =>
			work({
				database: {
					async transaction(run: (database: unknown) => unknown) {
						log.push('begin');

						const result = await run({
							async execute({ text }: { text: string }) {
								table = text.includes('api_tokens') ? 1 : 0;

								const removed = Math.min(expired[table] ?? 0, 1_000);

								expired[table] = (expired[table] ?? 0) - removed;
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

	const context: ScheduledTaskContext = {
		scheduledAt: new Date().toISOString(),
		signal: new AbortController().signal,
		occurrenceId: 'occurrence',
		taskName: 'auth-credential-prune',
		assertOwnership: async () => {
			if (++owned > ownedBatches) {
				throw new Error('Lease lost.');
			}
		},
	} as never;

	return { log, expired, run: () => prune(context) };
}

test('every expired credential goes, one transaction per batch, until a batch is not full', async () => {
	const { log, run } = pruning([2_500, 1_000]);

	await run();
	expect(log).toEqual(
		['0:1000', '0:1000', '0:500', '1:1000', '1:0'].flatMap((batch) => ['begin', batch, 'commit']),
	);
});

test('a run that lost its lease stops between batches and keeps what it removed', async () => {
	const { expired, run } = pruning([2_500, 10], 2);

	await expect(run()).rejects.toThrow('Lease lost.');
	expect(expired).toEqual([500, 10]);
});
