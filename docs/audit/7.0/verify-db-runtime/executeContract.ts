// What DatabaseSession.execute returns for the same UPDATE on each driver.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
import { resetMysqlLoaderForTests } from '/home/user/strata/src/core/database/mysqlNative';
import { createRawMysqlPool } from '/home/user/strata/src/core/database/rawMysql';

const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'pg', connections: {
	pg: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime', max: 1 },
	lite: { driver: 'sqlite', filename: import.meta.dir + '/contract.sqlite' },
} }) });
await app.start();
await app.run({ kind: 'command' }, async (s) => {
	const db = s.resolve(DATABASE_SESSION_TOKEN);
	for (const [name, sel, ph] of [['pgsql', db, '$1'], ['sqlite', db.connection('lite'), '?']] as const) {
		await sel.execute({ text: 'CREATE TABLE IF NOT EXISTS contract_t (id INTEGER PRIMARY KEY, v INTEGER)', params: [] });
		await sel.execute({ text: 'DELETE FROM contract_t', params: [] });
		await sel.execute({ text: 'INSERT INTO contract_t (id, v) VALUES (1, 0), (2, 0)', params: [] });
		const r: any = await sel.execute({ text: `UPDATE contract_t SET v = ${ph}`, params: [5] });
		console.log(`${name}: UPDATE of 2 rows -> rows=${JSON.stringify([...r])} length=${r.length} count=${r.count} affectedRows=${r[0]?.affectedRows}`);
		await sel.execute({ text: 'DROP TABLE contract_t', params: [] });
	}
});
await app.stop();
resetMysqlLoaderForTests(async () => ({ createPool: () => ({ on() {}, async end() {}, execute: async () => [[], []],
	getConnection: async () => ({ connection: { stream: { closed: false, once() {}, removeListener() {} } },
		async query(sql: string) { return sql.includes('@@session') ? [[{ strata_session_timezone: '+00:00' }], []] : [{ fieldCount: 0, affectedRows: 0, insertId: 0 }, undefined]; },
		async execute() { return [{ fieldCount: 0, affectedRows: 2, insertId: 0, changedRows: 2 }, undefined]; },
		release() {}, destroy() {} }) }) }));
const my = await createRawMysqlPool({ driver: 'mysql', url: 'mysql://u:p@h/db' });
const r: any = await my.execute({ text: 'UPDATE contract_t SET v = ?', params: [5] });
console.log(`mysql (mysql2 result shape): UPDATE of 2 rows -> rows=${JSON.stringify(r)} length=${r.length}`);
