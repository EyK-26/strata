import { test } from 'bun:test';

import { withOutboxes } from '/home/user/strata/tests/helpers/outboxApplication';

test('replay of a missing or non-failed delivery, and work() argument errors', async () => {
	await withOutboxes(
		[
			{ listeners: [{ name: 'receipt', event: 'orders.created', handle: async () => {} }] },
			{ listeners: [] },
		],
		async (fixture) => {
			const [outbox, removed] = fixture.outboxes;
			if (!outbox || !removed) throw new Error('fixture');

			console.log('replay(missing):', await outbox.replay('no-such-event', 'receipt').then(() => 'resolved', String));
			await fixture.publish(outbox);
			console.log('replay(pending):', await outbox.replay('order:1', 'receipt').then(() => 'resolved', String));
			console.log('removed.hasListener:', removed.hasListener('receipt'));

			let sync = 'returned a promise';
			try {
				void outbox.work({ signal: new AbortController().signal, pollMs: 0 }).catch(() => {});
			} catch (error) {
				sync = `threw synchronously: ${String(error)}`;
			}
			console.log('work(pollMs: 0):', sync);
		},
	);
});
