// Migration runner behaviour: concurrent runners without the (opt-in) lock, partial failure,
// status accuracy, and the lock on non-Postgres drivers.
import { runWithSqlDialect } from '/home/user/strata/src/core/database/dialect';
import { migrateDatabase, getMigrationStatus, rollbackDatabase } from '/home/user/strata/src/core/database/migrations/runner';
import { createSqliteConnection } from '/home/user/strata/src/core/database/sqliteConnection';

const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime';
const admin = new Bun.SQL(url);
await admin.unsafe('DROP TABLE IF EXISTS framework_migrations, mig_a, mig_counter, mig_partial');
await admin.unsafe('CREATE TABLE mig_counter (n int)');

let upCalls = 0;
const slowBackfill = {
	name: '0001_backfill',
	async up(db: any) { upCalls++; await db.unsafe('INSERT INTO mig_counter VALUES (1)'); await Bun.sleep(200); },
	async down() {},
};
const runner = () => runWithSqlDialect('pgsql', async () => {
	const db = new Bun.SQL(url); // what openPostgresAdminConnection returns
	try { return await migrateDatabase(db as any, [slowBackfill]); } finally { await db.close(); }
});
// Generated apps call migrateDatabase(db, migrations) with no options (advisoryLock defaults to false).
const r = await Promise.allSettled([runner(), runner()]);
console.log('1. two concurrent deploy runners:', r.map((x) => x.status === 'fulfilled' ? `applied ${x.value}` : `rejected: ${x.reason.message}`).join(' | '));
console.log('   up() ran', upCalls, 'times; backfill rows =', (await admin.unsafe('SELECT count(*)::int AS n FROM mig_counter'))[0].n);

const partial = {
	name: '0002_partial',
	async up(db: any) { await db.unsafe('CREATE TABLE mig_partial (id int)'); await db.unsafe('ALTER TABLE mig_partial ADD COLUMN broken nosuchtype'); },
	async down(db: any) { await db.unsafe('DROP TABLE mig_partial'); },
};
const fixed = { ...partial, async up(db: any) { await db.unsafe('CREATE TABLE mig_partial (id int)'); await db.unsafe('ALTER TABLE mig_partial ADD COLUMN ok int'); } };
await runWithSqlDialect('pgsql', () => migrateDatabase(admin as any, [slowBackfill, partial])).catch((e) => console.log('2. failing migration:', e.message));
console.log('   table left behind:', (await admin.unsafe("SELECT to_regclass('mig_partial')::text AS t"))[0].t);
await runWithSqlDialect('pgsql', () => migrateDatabase(admin as any, [slowBackfill, fixed])).catch((e) => console.log('   rerun after fixing the file:', e.message));

await runWithSqlDialect('pgsql', async () => {
	await admin.unsafe("INSERT INTO framework_migrations (name, batch) VALUES ('0000_deleted_file', 1)");
	const status = await getMigrationStatus(admin as any, [slowBackfill]);
	console.log('3. status with an applied migration whose file is gone:', JSON.stringify(status));
});

const sqlite = createSqliteConnection(import.meta.dir + '/mig.sqlite');
await runWithSqlDialect('sqlite', () => migrateDatabase(sqlite as any, [slowBackfill], { advisoryLock: true }))
	.catch((e) => console.log('4. advisoryLock on SQLite:', e.message));
sqlite.close();
await admin.unsafe('DROP TABLE IF EXISTS framework_migrations, mig_a, mig_counter, mig_partial');
await admin.close();
