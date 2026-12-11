// OPS-02 / PERF-01: cost per execution as a function of executions in flight.
// Usage: bun ops02.ts <mode> <K list> [reps=3]
//   mode empty: K concurrent app.run, each awaits a gate (no resources)
//   mode pin:   same, each holds one scope.acquire resource (as a DB transaction pin does)
//   mode ops:   same as empty, but each execution runs 10 scope operations (as DB queries do)
//   mode pg:    K concurrent app.run, each one Postgres transaction with pg_sleep(0.02), pool 50
import { createApplication } from '@getstrata/core/runtime/application';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { CORE_EXECUTION_OPERATIONS_TOKEN } from '@getstrata/core/contracts/executionOperations';

const [mode = 'empty', ks = '100,1000,2000', repsArg = '3'] = process.argv.slice(2);
const reps = Number(repsArg);
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_perf';
const app = createApplication({
	providers: [],
	...(mode === 'pg'
		? { services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url: URL, max: 50 } } }) }
		: {}),
});
await app.start();
const envelope = { kind: 'request', actor: { kind: 'system', policy: 'bench' } } as const;

async function once(k: number): Promise<number> {
	if (mode === 'pg') {
		const t = performance.now();
		await Promise.all(
			Array.from({ length: k }, () =>
				app.run(envelope, (scope) =>
					scope.resolve(DATABASE_SESSION_TOKEN).transaction((tx) => tx.execute({ text: 'SELECT pg_sleep(0.02)', params: [] })),
				),
			),
		);
		return performance.now() - t;
	}
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	let admitted = 0;
	const t = performance.now();
	const runs = Array.from({ length: k }, (_, i) =>
		app.run(envelope, async (scope) => {
			if (mode === 'pin') {
				await scope.acquire({ name: 'pin', open: () => ({ ok: true as const, value: i }), close: () => undefined });
			}
			if (mode === 'ops') {
				const ops = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);
				for (let j = 0; j < 10; j++) await ops.operation(async () => j);
			}
			admitted++;
			await gate;
		}),
	);
	while (admitted < k) await Bun.sleep(0);
	release();
	await Promise.all(runs);
	return performance.now() - t;
}

if (mode === 'pg') await once(100);
else await once(200);
for (const k of ks.split(',').map(Number)) {
	const xs: number[] = [];
	for (let r = 0; r < reps; r++) {
		Bun.gc(true);
		xs.push(await once(k));
	}
	xs.sort((a, b) => a - b);
	const med = xs[Math.floor(xs.length / 2)]!;
	const ideal = mode === 'pg' ? ` ideal~${((k / 50) * 20).toFixed(0)}ms` : '';
	console.log(
		`${mode} K=${String(k).padStart(5)} wall median=${med.toFixed(0)}ms [${xs[0]!.toFixed(0)}..${xs.at(-1)!.toFixed(0)}]${ideal} per-exec=${((med * 1000) / k).toFixed(0)}us`,
	);
}
const stopped = await app.stop();
console.log('stop successful', stopped.successful, 'phase', stopped.snapshot.phase);
process.exit(0);
