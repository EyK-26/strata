// OPS-02 reach: executions that hold no resources but run 10 execution operations each
// (what each DB query / cache call does), with K executions in flight (steady state).
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '/home/user/strata/src/core/contracts/executionOperations.ts';
const app = createApplication({ providers: [] });
await app.start();
for (const k of [25, 100, 400]) {
	const total = 1000; let next = 0; const t = performance.now();
	const worker = async () => { while (next < total) { next++; await app.run(async (scope) => {
		const ops = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);
		for (let i = 0; i < 10; i++) await ops.operation(async () => { await Bun.sleep(0); });
	}); } };
	await Promise.all(Array.from({ length: k }, worker));
	console.log(`ops-only K=${k} usPerExec=${(((performance.now() - t) * 1000) / total).toFixed(0)}`);
}
await app.stop();
