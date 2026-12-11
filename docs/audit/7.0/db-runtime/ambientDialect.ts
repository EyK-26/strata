// The migration runner reads its dialect from ambient async context, not from the database it is given.
import { migrateDatabase } from '/home/user/strata/src/core/database/migrations/runner';
import { runWithSqlDialect } from '/home/user/strata/src/core/database/dialect';
import { createSqliteConnection } from '/home/user/strata/src/core/database/sqliteConnection';
const db = createSqliteConnection(import.meta.dir + '/amb.sqlite');
await migrateDatabase(db as any, []).catch((e) => console.log('without runWithSqlDialect:', e.message));
// Wrong ambient dialect for the connection: runner emits PostgreSQL DDL to SQLite.
await runWithSqlDialect('pgsql', () => migrateDatabase(db as any, [])).then(
	() => console.log('pgsql dialect on a SQLite connection: accepted, framework_migrations columns =', JSON.stringify(db.unsafe)),
	(e) => console.log('pgsql dialect on a SQLite connection:', e.message));
const cols = await db.unsafe<any>("SELECT type FROM pragma_table_info('framework_migrations') WHERE name = 'run_on'");
console.log('run_on column type created on SQLite:', JSON.stringify(cols));
db.close();
