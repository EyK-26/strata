import { createApplication, resourceService } from '/home/user/strata/src/core/runtime/application.ts';
import { createServiceToken } from '/home/user/strata/src/core/contracts/token.ts';
const SESSION = createServiceToken<{ id: number }>('audit.session');
let attempt = 0;
const app = createApplication({
	services: [
		resourceService(SESSION, {
			lifetime: 'execution', dependencies: [] as const,
			create: () => ({ name: 'audit.session', open: () => { attempt++; return { ok: false as const, error: new Error('down'), disposition: 'not-acquired' as const }; }, close: () => undefined }),
		}),
	],
	providers: [],
});
await app.start();
const r = await app.run(() => 1).then((v) => ['ok', v], (e) => ['err', String(e)]);
const r2 = await app.run((s) => s.resolve(SESSION)).then((v) => ['ok', v], (e) => ['err', String(e)]);
console.log(r, r2, 'attempts', attempt, 'errors', app.state.errors.length, app.state.errors.map((e) => e.code));
await app.stop();
