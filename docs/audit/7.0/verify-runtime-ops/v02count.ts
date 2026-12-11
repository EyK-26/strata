// OPS-02 verification: deterministic work counters (element visits) inside the journal,
// per execution, as the number of concurrently live executions K grows.
import { ResourceJournal } from '/home/user/strata/src/core/runtime/resourceJournal.ts';
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';

const counters = { groupResourcesVisits: 0, pruneCalls: 0, pruneVisits: 0, viewVisits: 0, reverseVisits: 0, blockedVisits: 0, acquireScan: 0 };
const P = ResourceJournal.prototype as any;
const wrap = (name: string, f: (self: any) => void) => {
	const orig = P[name];
	P[name] = function (this: any, ...args: unknown[]) { f(this); return orig.apply(this, args); };
};
wrap('groupResources', (s) => { counters.groupResourcesVisits += s.resources.size; });
wrap('pruneGroups', (s) => { counters.pruneCalls++; counters.pruneVisits += s.taskKeys.size; });
wrap('view', (s) => { counters.viewVisits += s.resources.size; });
wrap('reverseResources', (s) => { counters.reverseVisits += s.resources.size; });
wrap('blockedGroups', (s) => { counters.blockedVisits += s.resources.size; });
wrap('acquire', (s) => { counters.acquireScan += s.resources.size; });

const mode = process.argv[2] ?? 'burst';
const ks = (process.argv[3] ?? '50,100,200,400').split(',').map(Number);
const app = createApplication({ providers: [] });
await app.start();
for (const k of ks) {
	for (const key of Object.keys(counters)) (counters as any)[key] = 0;
	const started = performance.now();
	if (mode === "burst") {
		// K executions in flight at once, released together (auditor's scenario)
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		let entered = 0;
		const runs = Array.from({ length: k }, (_, i) => app.run(async (scope) => {
			await scope.acquire({ name: 'pin', open: () => ({ ok: true as const, value: i }), close: () => undefined });
			entered++;
			await gate;
		}));
		while (entered < k) await Bun.sleep(1);
		release();
		await Promise.all(runs);
	} else {
		// steady state: N=2000 executions, at most K in flight, each holds its pin ~1ms
		const total = 2000; let next = 0;
		const worker = async () => {
			while (next < total) {
				const i = next++;
				await app.run(async (scope) => {
					await scope.acquire({ name: 'pin', open: () => ({ ok: true as const, value: i }), close: () => undefined });
					await Bun.sleep(1);
				});
			}
		};
		await Promise.all(Array.from({ length: k }, worker));
	}
	const n = mode === 'burst' ? k : 2000;
	const ms = performance.now() - started;
	const per = (v: number) => (v / n).toFixed(0);
	console.log(`${mode} K=${k} usPerExec=${((ms * 1000) / n).toFixed(0)} perExec: groupResourcesVisits=${per(counters.groupResourcesVisits)} pruneVisits=${per(counters.pruneVisits)} viewVisits=${per(counters.viewVisits)} reverseVisits=${per(counters.reverseVisits)} blockedVisits=${per(counters.blockedVisits)} acquireScan=${per(counters.acquireScan)}`);
}
console.log('stop', (await app.stop()).successful);
