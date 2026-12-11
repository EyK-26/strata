// DBR-08: can an operator set statement_timeout through the connection URL (a workaround)?
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
for (const suffix of ['?options=-c%20statement_timeout%3D500', '?statement_timeout=500']) {
	const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime' + suffix;
	try {
		const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'm', connections: { m: { driver: 'pgsql', url, max: 1 } } }) });
		await app.start();
		const r = await app.run({ kind: 'command' }, (s) => s.resolve(DATABASE_SESSION_TOKEN).execute({ text: "SELECT current_setting('statement_timeout') AS st, pg_sleep(1.5)", params: [] }))
			.then((x: any) => 'completed, statement_timeout=' + x[0].st, (e: any) => 'rejected: ' + (e.cause?.message ?? e.message));
		console.log(suffix, '->', r);
		await app.stop();
	} catch (e: any) { console.log(suffix, '-> setup failed', e.code ?? e.message); }
}
