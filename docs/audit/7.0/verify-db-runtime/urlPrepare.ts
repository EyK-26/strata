// DBR-16: can prepared statements be disabled through the URL (PgBouncer transaction mode)?
import { createRawPostgresPool } from '/home/user/strata/src/core/database/rawPostgres';
for (const suffix of ['', '?prepare=false']) {
	try {
		const pool = createRawPostgresPool({ driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime' + suffix, max: 1 });
		for (let n = 1; n <= 20; n++) await pool.execute({ text: `SELECT ${n} AS n WHERE $1::int > 0`, params: [1] });
		const [r] = await pool.execute<any>({ text: 'SELECT count(*)::int AS stmts FROM pg_prepared_statements', params: [] });
		console.log(JSON.stringify(suffix || '(none)'), '-> server prepared statements:', r.stmts);
		await pool.close();
	} catch (e: any) { console.log(suffix, '-> failed:', e.message); }
}
