// Proof: a failing execution-lifetime resource (e.g. a per-request connection during an
// outage) appends one diagnostic per execution to the application forever, and every
// publish() copies the whole list, so per-run cost grows with uptime.
import { createApplication, resourceService } from '/home/user/strata/src/core/runtime/application.ts';
import { createServiceToken } from '/home/user/strata/src/core/contracts/token.ts';

const SESSION = createServiceToken<{ id: number }>('audit.session');
let attempt = 0;
const app = createApplication({
	services: [
		resourceService(SESSION, {
			lifetime: 'execution',
			dependencies: [] as const,
			create: () => ({
				name: 'audit.session',
				open: () => ({ ok: false as const, error: new Error(`db down ${++attempt}`), disposition: 'not-acquired' as const }),
				close: () => undefined,
			}),
		}),
	],
	providers: [],
});
await app.start();
const batch = 5000;
for (let round = 1; round <= 6; round++) {
	const started = performance.now();
	for (let i = 0; i < batch; i++) {
		await app.run(() => 1).catch(() => {});
	}
	Bun.gc(true);
	const ms = performance.now() - started;
	console.log(
		`after ${round * batch} runs: snapshot.errors=${app.state.errors.length} heapMB=${(process.memoryUsage().heapUsed / 1e6).toFixed(1)} batchMs=${ms.toFixed(0)} usPerRun=${((ms * 1000) / batch).toFixed(0)}`,
	);
}
await app.stop();
