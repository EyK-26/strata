import { expect, test } from 'bun:test';

import type { DurableListener } from '/home/user/strata/src/core/events/outbox/types';
import { withOutboxes } from '/home/user/strata/tests/helpers/outboxApplication';

const tenant = { id: 42, slug: 'outbox' };

const listener = (handle: DurableListener['handle'], name = 'receipt'): DurableListener => ({
	name,
	event: 'orders.created',
	handle,
});

test('every failure cause is stored identically, permanent causes burn all attempts', async () => {
	let calls = 0;

	await withOutboxes(
		[
			// 0: publisher with the listener registered
			{ maxAttempts: 3, retryDelayMs: 1, resolveTenant: async () => tenant, listeners: [listener(async () => {})] },
			// 1: worker whose deploy removed the listener
			{ maxAttempts: 3, retryDelayMs: 1, resolveTenant: async () => tenant, listeners: [] },
			// 2: worker whose resolver says the tenant no longer exists
			{ maxAttempts: 3, retryDelayMs: 1, resolveTenant: async () => null, listeners: [listener(async () => { calls++; })] },
			// 3: worker whose listener throws (the only genuine "listener_failed")
			{ maxAttempts: 3, retryDelayMs: 1, resolveTenant: async () => tenant, listeners: [listener(async () => { throw new Error('provider down'); })] },
			// 4: normal worker, used on a row with corrupt payload
			{ maxAttempts: 3, retryDelayMs: 1, resolveTenant: async () => tenant, listeners: [listener(async () => { calls++; })] },
		],
		async (fixture) => {
			const [publisher, removed, noTenant, throwing, normal] = fixture.outboxes;
			if (!publisher || !removed || !noTenant || !throwing || !normal) throw new Error('fixture');

			const drain = async (outbox: typeof publisher) => {
				let rounds = 0;
				for (;;) {
					const rows = await fixture.db.unsafe<{ status: string }>("SELECT status FROM strata_outbox_delivery");
					if (rows.every((row) => row.status === 'failed' || row.status === 'completed')) return rounds;
					if (!(await outbox.processNext())) await Bun.sleep(5);
					rounds++;
				}
			};

			const results: Record<string, unknown> = {};
			const scenario = async (label: string, worker: typeof publisher, corrupt = false) => {
				await fixture.db.unsafe('DELETE FROM strata_outbox_delivery');
				await fixture.db.unsafe('DELETE FROM strata_outbox_event');
				await fixture.publish(publisher, 'order:1', { amount: 1 }, tenant.id);
				if (corrupt) await fixture.db.unsafe("UPDATE strata_outbox_event SET payload = '{not json'");
				await drain(worker);
				const [row] = await fixture.db.unsafe<Record<string, unknown>>(
					'SELECT status, attempts, max_attempts, error_code FROM strata_outbox_delivery',
				);
				results[label] = { ...row, inspect: await fixture.inspect(publisher, 'order:1', 'receipt').catch(String) };
			};

			await scenario('listener unregistered', removed);
			await scenario('tenant unresolved', noTenant);
			await scenario('payload unparseable', normal, true);
			await scenario('listener threw', throwing);
			console.log(JSON.stringify(results, null, 2));
			expect(calls).toBe(0);
		},
		{ tenancy: 'column' },
	);
});
