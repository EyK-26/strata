import { ResourceJournal } from '/home/user/strata/src/core/runtime/resourceJournal.ts';
import { createApplication, resourceService } from '/home/user/strata/src/core/runtime/application.ts';
import { createServiceToken } from '/home/user/strata/src/core/contracts/token.ts';
let visits = 0; const P = ResourceJournal.prototype as any; const orig = P.groupResources;
P.groupResources = function (this: any, g: unknown) { visits += this.resources.size; return orig.call(this, g); };
let down = false;
const T = createServiceToken<{ id: number }>('audit.client');
const app = createApplication({ providers: [], services: [resourceService(T, { lifetime: 'execution', dependencies: [] as const,
	create: () => ({ name: 'audit.client', open: async () => { if (down) throw new Error('ECONNREFUSED'); return { ok: true as const, value: { id: 1 } }; }, close: () => undefined }) })] });
await app.start();
const batch = async (label: string, n: number) => { visits = 0; for (let i = 0; i < n; i++) await app.run(() => 1).catch(() => {});
	console.log(`${label}: groupResourcesVisits/run=${(visits / n).toFixed(0)} retained=${app.state.retainedResources.length} errors=${app.state.errors.length}`); };
await batch('healthy', 100); down = true; await batch('outage', 300); down = false; await batch('healthy after', 100);
await app.stop();
