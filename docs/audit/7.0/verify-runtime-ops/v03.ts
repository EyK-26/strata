// OPS-03: an execution-lifetime resource whose open throws during an "outage" leaves one
// unknown resource + one diagnostic per run; after recovery healthy runs stay slower.
import { createApplication, resourceService } from '/home/user/strata/src/core/runtime/application.ts';
import { createServiceToken } from '/home/user/strata/src/core/contracts/token.ts';
let down = false;
const T = createServiceToken<{ id: number }>('audit.client');
const app = createApplication({ providers: [], services: [resourceService(T, { lifetime: 'execution', dependencies: [] as const,
	create: () => ({ name: 'audit.client', open: async () => { if (down) throw new Error('ECONNREFUSED'); return { ok: true as const, value: { id: 1 } }; }, close: () => undefined }) })] });
await app.start();
const batch = async (label: string, n: number) => { const t = performance.now(); let failed = 0;
	for (let i = 0; i < n; i++) await app.run(() => 1).catch(() => failed++);
	console.log(`${label}: runs=${n} failed=${failed} usPerRun=${(((performance.now() - t) * 1000) / n).toFixed(0)} errors=${app.state.errors.length} retained=${app.state.retainedResources.length}`); };
await batch('healthy before', 500);
down = true; await batch('outage', 600);
down = false; await batch('healthy after recovery', 500);
const r = await app.stop(); console.log('stop successful', r.successful, 'codes', [...new Set(r.snapshot.errors.map((e) => e.code))]);
