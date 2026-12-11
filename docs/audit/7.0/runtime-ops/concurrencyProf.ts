import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
const app = createApplication({ providers: [] });
await app.start();
const k = 1000; let entered = 0; let release!: () => void; const gate = new Promise<void>((r) => (release = r));
const runs = Array.from({ length: k }, (_, i) => app.run(async (scope) => { await scope.acquire({ name: 'pin', open: () => ({ ok: true as const, value: i }), close: () => undefined }); entered++; await gate; }));
while (entered < k) await Bun.sleep(1);
release(); await Promise.all(runs); await app.stop();
