import { test } from 'bun:test';

import { withOutboxes } from '/home/user/strata/tests/helpers/outboxApplication';

test('replay of a retired listener requeues it; worker without it burns attempts again', async () => {
	await withOutboxes(
		[
			{ maxAttempts: 2, retryDelayMs: 1, listeners: [{ name: 'receipt', event: 'orders.created', handle: async () => {} }] },
			{ maxAttempts: 2, retryDelayMs: 1, listeners: [] },
		],
		async (fixture) => {
			const [publisher, removed] = fixture.outboxes;
			if (!publisher || !removed) throw new Error('fixture');
			await fixture.publish(publisher);
			for (let i = 0; i < 50; i++) {
				const [row] = await fixture.delivery();
				if (row?.status === 'failed') break;
				if (!(await removed.processNext())) await Bun.sleep(5);
			}
			console.log('after drain by worker without listener:', await fixture.delivery());
			console.log('removed.replay:', await removed.replay('order:1', 'receipt').then(() => 'resolved', String));
			console.log('after replay:', await fixture.delivery());
			console.log('completed replay:', await publisher.replay('order:1', 'nope').then(() => 'resolved', String));
		},
	);
});
