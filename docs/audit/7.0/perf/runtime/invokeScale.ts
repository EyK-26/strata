// Cost of one Application.run() (persistence invoke) as a function of how many are in flight.
import { benchDefinition, defineApp } from './appFixture';

const app = defineApp(benchDefinition());
const boot = await (app as any).bootstrapApp({ migrate: false });
const envelope = { kind: 'request', actor: { kind: 'system', policy: 'bench' } } as const;

// Warm up
for (let i = 0; i < 2000; i++) await boot.invoke(envelope, async () => 1);

const sequential = async (n: number) => {
	const t0 = performance.now();
	for (let i = 0; i < n; i++) await boot.invoke(envelope, async () => 1);
	return (performance.now() - t0) / n;
};

const concurrent = async (n: number) => {
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const t0 = performance.now();
	const all = Array.from({ length: n }, () => boot.invoke(envelope, async () => { await gate; return 1; }));
	await Bun.sleep(0);
	const t1 = performance.now();
	release();
	await Promise.all(all);
	const t2 = performance.now();
	return { perInvokeUs: ((t2 - t0) * 1000) / n, startMs: t1 - t0, finishMs: t2 - t1 };
};

console.log(`sequential: ${(1000 * (await sequential(5000))).toFixed(1)} us/invoke`);
for (const n of [1, 10, 100, 500, 1000, 2000, 4000]) {
	const runs = [] as number[];
	let last: any;
	for (let r = 0; r < 3; r++) {
		last = await concurrent(n);
		runs.push(last.perInvokeUs);
	}
	runs.sort((a, b) => a - b);
	console.log(`in-flight=${String(n).padStart(5)}  per-invoke median=${runs[1]!.toFixed(1)}us [${runs[0]!.toFixed(1)}..${runs[2]!.toFixed(1)}]  finish(ms)=${last.finishMs.toFixed(1)}`);
}
await boot.application.stop({ reason: 'done' });
