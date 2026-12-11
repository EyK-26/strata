// Realistic variant: K concurrent executions each running one Postgres transaction
// (pool max 50, 20ms query). Cost per execution should be flat if bookkeeping is linear.
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings.ts';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens.ts';

const app = createApplication({
	providers: [],
	services: createDatabaseBindings({
		default: 'main',
		connections: { main: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_runtime_ops', max: 50 } },
	}),
});
await app.start();
for (const k of (process.argv[2] ?? '100,200,400,800').split(',').map(Number)) {
	const started = performance.now();
	await Promise.all(
		Array.from({ length: k }, () =>
			app.run({ kind: 'request', actor: { kind: 'system', policy: 'audit' } }, async (scope) =>
				scope.resolve(DATABASE_SESSION_TOKEN).transaction((tx) => tx.execute({ text: 'SELECT pg_sleep(0.02)', params: [] })),
			),
		),
	);
	const ms = performance.now() - started;
	// Ideal wall time with 50 connections and 20ms queries: k/50*20ms
	console.log(`K=${k} wall=${ms.toFixed(0)}ms ideal~${((k / 50) * 20).toFixed(0)}ms perTx=${((ms * 1000) / k).toFixed(0)}us`);
}
console.log('stop', (await app.stop()).successful);
