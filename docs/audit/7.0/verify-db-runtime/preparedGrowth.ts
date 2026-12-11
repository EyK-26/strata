// Server-side prepared statements accumulate per pooled connection for every distinct SQL text
// (e.g. eager-load IN lists of varying length). No option exists to disable or bound them.
import { createRawPostgresPool } from '/home/user/strata/src/core/database/rawPostgres';
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';

const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime';
const pool = createRawPostgresPool({ driver: 'pgsql', url, max: 1 });
const mem = async () => (await pool.execute<any>({ text: 'SELECT count(*)::int AS stmts, (SELECT sum(total_bytes) FROM pg_backend_memory_contexts)::bigint AS bytes FROM pg_prepared_statements', params: [] }))[0];
console.log('before:', await mem());
for (let n = 1; n <= 3000; n++) {
	const placeholders = Array.from({ length: n % 100 + 1 }, (_, i) => `$${i + 1}`).join(',');
	const params = Array.from({ length: n % 100 + 1 }, (_, i) => i);
	await pool.execute({ text: `SELECT count(*) FROM generate_series(1,1) WHERE ${n} > 0 AND 1 IN (${placeholders})`, params });
}
const after = await mem();
console.log('after 3000 distinct statements:', after, `(~${Math.round(Number(after.bytes) / 1048576)} MiB backend memory)`);
await pool.close();
try {
	createDatabaseBindings({ default: 'm', connections: { m: { driver: 'pgsql', url, prepare: false } as any } });
	console.log('prepare:false accepted');
} catch (e: any) { console.log('prepare:false option ->', e.code); }
