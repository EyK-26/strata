// Statements the MySQL raw pool sends per ordinary execute() and per transaction, using a recording fake mysql2.
import { resetMysqlLoaderForTests } from '/home/user/strata/src/core/database/mysqlNative';
import { createRawMysqlPool } from '/home/user/strata/src/core/database/rawMysql';

const log: string[] = [];
let failReleaseOnce = false;
const fakeConnection = () => {
	const stream = { closed: false, once() {}, removeListener() {} };
	return {
		connection: { stream },
		async query(sql: string) { log.push(sql); return sql.includes('@@session.time_zone') ? [[{ strata_session_timezone: '+00:00' }], []] : [[], []]; },
		async execute(sql: string) { log.push(sql); return sql.includes('@@session.time_zone') ? [[{ strata_session_timezone: '+00:00' }], []] : [[{ ok: 1 }], []]; },
		async beginTransaction() { log.push('BEGIN'); }, async commit() { log.push('COMMIT'); }, async rollback() { log.push('ROLLBACK'); },
		release() { if (failReleaseOnce) { failReleaseOnce = false; throw new Error('release failed once'); } },
		destroy() { stream.closed = true; },
	};
};
resetMysqlLoaderForTests(async () => ({
	createPool: () => ({ on() {}, async end() {}, execute: async () => [[], []], getConnection: async () => fakeConnection() }),
}));
const pool = await createRawMysqlPool({ driver: 'mysql', url: 'mysql://u:p@h/db' });
await pool.execute({ text: 'SELECT id FROM notes WHERE id = ?', params: [1] });
console.log('one execute() sent:', JSON.stringify(log)); log.length = 0;
const out = await pool.checkout();
if (out.ok) { await out.value.begin(async (tx) => { await tx.execute({ text: 'UPDATE notes SET v = 1 WHERE id = ?', params: [1] }); return { finish: 'commit', result: 1 }; }); await out.value.release(); }
console.log('one transaction sent:', JSON.stringify(log)); log.length = 0;
failReleaseOnce = true;
await pool.execute({ text: 'SELECT 1', params: [] }).catch((e) => console.log('execute with one failed release ->', e.message));
for (let i = 0; i < 3; i++) await pool.execute({ text: 'SELECT 1', params: [] }).catch((e) => console.log(`later execute #${i + 1} ->`, e.message));
const c = await pool.checkout(); console.log('later checkout ->', c.ok ? 'ok' : (c as any).error.message);
await pool.close().catch((e) => console.log('close() ->', e.message));
