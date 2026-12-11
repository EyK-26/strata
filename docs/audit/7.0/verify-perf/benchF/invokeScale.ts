// PERF-01: K concurrent boot.invoke (persistence invocation of a defineApp app), each awaiting a gate.
import { fixture, stats } from './fixture';
console.log = () => {};
const boot = await fixture().bootstrapApp({ migrate: false });
const env = { kind: 'request', actor: { kind: 'system', policy: 'bench' } } as const;
for (let i = 0; i < 2000; i++) await boot.invoke(env, async () => 1);
for (const k of (process.argv[2] ?? '100,1000,2000,4000').split(',').map(Number)) {
	const xs: number[] = [];
	for (let r = 0; r < 3; r++) {
		let release!: () => void; const gate = new Promise<void>((res) => (release = res)); let started = 0;
		const t = performance.now();
		const all = Array.from({ length: k }, () => boot.invoke(env, async () => { started++; await gate; return 1; }));
		while (started < k) await Bun.sleep(0);
		release(); await Promise.all(all); xs.push(((performance.now() - t) * 1000) / k);
	}
	process.stderr.write(`in-flight=${String(k).padStart(5)} us/invoke=${stats(xs).fmt(0)}\n`);
}
await boot.application.stop({ reason: 'done' }); process.exit(0);
