import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
const app = createApplication({ providers: [] });
await app.start();
for (const k of [25, 100, 400]) {
	const total = 2000; let next = 0; const started = performance.now();
	const worker = async () => { while (next < total) { next++; await app.run(async () => { await Bun.sleep(1); }); } };
	await Promise.all(Array.from({ length: k }, worker));
	console.log(`steady-nopin K=${k} usPerExec=${(((performance.now() - started) * 1000) / total).toFixed(0)}`);
}
await app.stop();
