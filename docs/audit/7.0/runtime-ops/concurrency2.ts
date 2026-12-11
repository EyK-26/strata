// Same as concurrency.ts but the executions acquire nothing: only the per-execution
// task groups the runtime registers itself.
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
const withPin = process.argv[2] === 'pin';
const app = createApplication({ providers: [] });
await app.start();
for (const k of [250, 500, 1000, 1500]) {
	let release!: () => void;
	let entered = 0;
	const gate = new Promise<void>((r) => (release = r));
	const started = performance.now();
	const runs = Array.from({ length: k }, (_, i) =>
		app.run(async (scope) => {
			if (withPin) await scope.acquire({ name: 'pin', open: () => ({ ok: true as const, value: i }), close: () => undefined });
			entered++;
			await gate;
		}),
	);
	while (entered < k) await Bun.sleep(1);
	const admitted = performance.now();
	release();
	await Promise.all(runs);
	const done = performance.now();
	console.log(`${withPin ? 'pin' : 'nopin'} K=${k} admit=${(admitted - started).toFixed(0)}ms settle=${(done - admitted).toFixed(0)}ms perExecution=${(((done - started) * 1000) / k).toFixed(0)}us`);
}
await app.stop();
