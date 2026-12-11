// Proof: with K executions in flight, each holding one owned resource (as every database
// transaction does with its connection pin), admission/settlement cost grows with K
// because the journal scans every live resource on acquire, finalize and each publish().
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';

const app = createApplication({ providers: [] });
await app.start();
for (const k of [250, 500, 1000, 2000, 4000]) {
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const started = performance.now();
	const runs = Array.from({ length: k }, (_, i) =>
		app.run(async (scope) => {
			await scope.acquire({ name: 'pin', open: () => ({ ok: true as const, value: i }), close: () => undefined });
			await gate;
		}),
	);
	await Bun.sleep(0);
	// wait until all acquired
	while (app.state.retainedResources.length < k) await Bun.sleep(1);
	const admitted = performance.now();
	release();
	await Promise.all(runs);
	const done = performance.now();
	console.log(`K=${k} admit=${(admitted - started).toFixed(0)}ms settle=${(done - admitted).toFixed(0)}ms perExecution=${(((done - started) * 1000) / k).toFixed(0)}us`);
}
await app.stop();
