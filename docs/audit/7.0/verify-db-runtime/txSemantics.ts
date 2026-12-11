// Transaction semantics and connection release on error paths (pgsql max:1 and sqlite).
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';

const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'pg', connections: {
	pg: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime', max: 1 },
	lite: { driver: 'sqlite', filename: import.meta.dir + '/tx.sqlite' },
} }) });
await app.start();
const run = <T>(w: (db: any) => Promise<T>) => app.run({ kind: 'command' }, (s) => w(s.resolve(DATABASE_SESSION_TOKEN)));
for (const [name, conn, ph] of [['pgsql', 'pg', '$1'], ['sqlite', 'lite', '?']] as const) {
	const sel = (db: any) => db.connection(conn);
	await run((db) => sel(db).execute({ text: 'DROP TABLE IF EXISTS txs', params: [] }));
	await run((db) => sel(db).execute({ text: 'CREATE TABLE txs (id INTEGER PRIMARY KEY)', params: [] }));
	const ins = (tx: any, id: number) => tx.execute({ text: `INSERT INTO txs (id) VALUES (${ph})`, params: [id] });
	const out: string[] = [];
	await run((db) => sel(db).transaction(async (tx: any) => { await ins(tx, 1); throw new Error('boom'); })).catch((e) => out.push(`throw->${e.message}`));
	await run((db) => sel(db).transaction(async (tx: any) => { await ins(tx, 2); await tx.transaction(async (c: any) => { await ins(c, 3); throw new Error('child'); }).catch(() => {}); }));
	await run((db) => sel(db).transaction(async (tx: any) => { await ins(tx, 4); await ins(tx, 4).catch(() => {}); })).catch((e) => out.push(`caught-sql->${e.code}`));
	let leaked = 0;
	for (let i = 0; i < 20; i++) await run((db) => sel(db).transaction(async (tx: any) => { await tx.execute({ text: 'SELECT nonsense_column FROM txs', params: [] }); })).catch(() => leaked++);
	const ab = new AbortController();
	const aborted = app.run({ kind: 'request', signal: ab.signal }, (s) => s.resolve(DATABASE_SESSION_TOKEN).connection(conn).transaction(async (tx: any) => { await ins(tx, 9); ab.abort(); await Bun.sleep(10); await ins(tx, 10); })).then(() => 'committed', (e) => 'rejected');
	out.push(`abort-mid-tx->${await aborted}`);
	const rows = await run((db) => sel(db).execute({ text: 'SELECT id FROM txs ORDER BY id', params: [] }));
	console.log(`${name}: ${out.join(', ')} | 20 failed tx then query ok | rows=${JSON.stringify(rows.map((r: any) => r.id))}`);
	await run((db) => sel(db).execute({ text: 'DROP TABLE txs', params: [] }));
}
await app.stop();
