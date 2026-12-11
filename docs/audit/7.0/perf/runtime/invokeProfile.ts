import { benchDefinition, defineApp } from './appFixture';
const app = defineApp(benchDefinition());
const boot = await (app as any).bootstrapApp({ migrate: false });
const envelope = { kind: 'request', actor: { kind: 'system', policy: 'bench' } } as const;
const mode = process.argv[2];
if (mode === 'seq') {
	for (let i = 0; i < 40000; i++) await boot.invoke(envelope, async () => 1);
} else {
	for (let k = 0; k < 3; k++) {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const all = Array.from({ length: 4000 }, () => boot.invoke(envelope, async () => { await gate; return 1; }));
		await Bun.sleep(0);
		release();
		await Promise.all(all);
	}
}
await boot.application.stop({ reason: 'done' });
process.exit(0);
