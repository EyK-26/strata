// RLS business requests run the whole handler inside one tenant transaction (httpPersistence.ts:276),
// so each in-flight request pins a pooled connection; the generated pool is max 5.
import { createPersistenceInvocation } from '/home/user/strata/src/bootstrap/persistenceInvocation';
import { resolveDatabaseOptions } from '/home/user/strata/src/bootstrap/databaseCommands';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { createApplication } from '/home/user/strata/src/core/runtime/application';

const options = resolveDatabaseOptions({ APP_ENV: 'production', DATABASE_URL: 'postgresql://strata_app:dev-strata-app-change-me@localhost:5432/audit_verify_db_runtime' }, { driver: 'pgsql' });
console.log('generated app pool options:', JSON.stringify({ ...options, url: '<redacted>' }));
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: options } }) });
await app.start();
const invoke = createPersistenceInvocation(app, 'main');
const request = () => invoke({ kind: 'request', tenant: { id: 1 } }, ({ database, policy }) =>
	policy.run(database, { kind: 'tenant', tenantId: 1 }, async (tx) => {
		await tx.execute({ text: 'SELECT count(*) FROM notes', params: [] });
		await Bun.sleep(500); // handler awaits an external API (payment, mail, S3) while the transaction is open
	}));
const t0 = performance.now();
await Promise.all(Array.from({ length: 15 }, request));
console.log(`15 concurrent requests with a 500ms handler took ${Math.round(performance.now() - t0)}ms (3 waves of 5)`);
await app.stop();
