// Public createDatabaseQueryProxy(poolA) routes to ANY active ambient connection, even another pool's transaction.
import { createDatabaseQueryProxy } from '/home/user/strata/src/core/database/queryProxy';
import { createSqliteConnection } from '/home/user/strata/src/core/database/sqliteConnection';
const a = createSqliteConnection(import.meta.dir + '/proxyA.sqlite');
const b = createSqliteConnection(import.meta.dir + '/proxyB.sqlite');
await a.unsafe("CREATE TABLE IF NOT EXISTS whoami (name TEXT)"); await a.unsafe("DELETE FROM whoami"); await a.unsafe("INSERT INTO whoami VALUES ('A')");
await b.unsafe("CREATE TABLE IF NOT EXISTS whoami (name TEXT)"); await b.unsafe("DELETE FROM whoami"); await b.unsafe("INSERT INTO whoami VALUES ('B')");
const poolA: any = Object.assign((s: TemplateStringsArray) => a.unsafe(s.join('?')), { unsafe: a.unsafe.bind(a) });
const proxyA = createDatabaseQueryProxy(poolA);
console.log('proxyA outside any transaction ->', JSON.stringify(await proxyA.unsafe('SELECT name FROM whoami')));
await b.begin(async () => {
	console.log('proxyA inside a transaction of database B ->', JSON.stringify(await proxyA.unsafe('SELECT name FROM whoami')));
});
a.close(); b.close();
