// V02: one transient "connection refused" during an idle claim ends SqlOutbox.work() (the outbox:work process).
import { withOutboxes } from '/home/user/strata/tests/helpers/outboxApplication';
await withOutboxes([{ listeners: [{ name: 'receipt', event: 'orders.created', handle: async () => {} }] }], async (fixture) => {
	const [outbox] = fixture.outboxes;
	let claims = 0;
	fixture.faults.beforeBegin = (policy) => {
		if (policy !== 'outbox.claim') return undefined;
		claims++;
		// what Bun SQL raises while the server restarts or fails over (see deadlineError.ts)
		return claims === 3 ? Object.assign(new Error('Failed to connect'), { name: 'PostgresError', code: 'ERR_POSTGRES_CONNECTION_REFUSED' }) : undefined;
	};
	const controller = new AbortController();
	const t0 = performance.now();
	const outcome = await Promise.race([
		outbox!.work({ signal: controller.signal, pollMs: 20 }).then(() => 'resolved', (e: any) => `rejected after ${Math.round(performance.now() - t0)}ms: ${e?.constructor?.name}(${e?.code ?? ''}) -> ${e?.cause?.code ?? e?.cause?.message}`),
		Bun.sleep(1500).then(() => 'still polling after 1.5s'),
	]);
	controller.abort();
	console.log(`claims attempted: ${claims}; work():`, outcome);
});
