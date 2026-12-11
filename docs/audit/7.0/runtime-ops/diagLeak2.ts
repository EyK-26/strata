// Proof: per-execution resource failures that are "unknown" (open throws) or cleanup
// failures (close throws) are appended to the application's diagnostics forever and keep
// their resource and group in the journal; every publish() copies diagnostics and scans
// the journal, so per-run cost and heap grow with uptime.
import { createApplication, resourceService } from '/home/user/strata/src/core/runtime/application.ts';
import { createServiceToken } from '/home/user/strata/src/core/contracts/token.ts';

const mode = process.argv[2] ?? 'open-throws';
const SESSION = createServiceToken<{ id: number }>('audit.session');
const app = createApplication({
	services: [
		resourceService(SESSION, {
			lifetime: 'execution',
			dependencies: [] as const,
			create: () => ({
				name: 'audit.session',
				open: () => {
					if (mode === 'open-throws') throw new Error('connect ECONNREFUSED');
					return { ok: true as const, value: { id: 1 } };
				},
				close: () => {
					if (mode === 'close-throws') throw new Error('release failed');
				},
			}),
		}),
	],
	providers: [],
});
await app.start();
const batch = Number(process.argv[3] ?? 250);
for (let round = 1; round <= Number(process.argv[4] ?? 4); round++) {
	const started = performance.now();
	for (let i = 0; i < batch; i++) await app.run(() => 1).catch(() => {});
	const ms = performance.now() - started;
	Bun.gc(true);
	console.log(
		`${mode} runs=${round * batch} errors=${app.state.errors.length} retained=${app.state.retainedResources.length} heapMB=${(process.memoryUsage().heapUsed / 1e6).toFixed(1)} usPerRun=${((ms * 1000) / batch).toFixed(0)}`,
	);
}
const t = performance.now();
const result = await app.stop();
console.log('stop successful=', result.successful, 'ms=', (performance.now() - t).toFixed(0));
