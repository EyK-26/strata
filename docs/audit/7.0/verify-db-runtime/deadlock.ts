// Deadlock / serialization failure: classification and retry support.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens';
import { createApplication } from '/home/user/strata/src/core/runtime/application';
import { mapDatabaseHttpError } from '/home/user/strata/src/core/http/databaseError';

const url = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_runtime';
const app = createApplication({ providers: [], services: createDatabaseBindings({ default: 'main', connections: { main: { driver: 'pgsql', url, max: 4 } } }) });
await app.start();
const run = <T>(w: (db: any) => Promise<T>) => app.run({ kind: 'command' }, (s) => w(s.resolve(DATABASE_SESSION_TOKEN)));
await run((db) => db.execute({ text: 'DROP TABLE IF EXISTS dl; CREATE TABLE dl (id int primary key, v int); INSERT INTO dl VALUES (1,0),(2,0)', params: [] }).catch(async () => {
	await db.execute({ text: 'DROP TABLE IF EXISTS dl', params: [] });
	await db.execute({ text: 'CREATE TABLE dl (id int primary key, v int)', params: [] });
	await db.execute({ text: 'INSERT INTO dl VALUES (1,0),(2,0)', params: [] });
}));

let step!: () => void; const both = new Promise<void>((r) => (step = r)); let count = 0;
const arrive = () => { if (++count === 2) step(); return both; };
const tx = (a: number, b: number) => run((db) => db.transaction(async (t: any) => {
	await t.execute({ text: 'UPDATE dl SET v = v + 1 WHERE id = $1', params: [a] });
	await arrive();
	await t.execute({ text: 'UPDATE dl SET v = v + 1 WHERE id = $1', params: [b] });
}));
const results = await Promise.allSettled([tx(1, 2), tx(2, 1)]);
for (const r of results) {
	if (r.status === 'fulfilled') { console.log('fulfilled'); continue; }
	let e: any = r.reason;
	const chain: string[] = [];
	while (e) { chain.push(`${e.constructor?.name}(${e.code ?? e.errno ?? ''}${e.data ? ',data=' + e.data : ''})`); e = e.errors?.[0] ?? e.cause; }
	console.log('rejected:', chain.join(' -> '));
	const top = r.reason?.errors?.[0] ?? r.reason;
	const http = mapDatabaseHttpError(top);
	console.log('  HTTP mapping:', http.constructor.name, (http as any).status ?? (http as any).statusCode);
}
// Is there any isolation-level / retry option?
try {
	await run((db) => db.transaction(async () => 1, { isolationLevel: 'serializable' } as any));
} catch (e: any) { console.log('transaction({ isolationLevel }) ->', e.code); }
try {
	await run((db) => db.transaction(async () => 1, { retries: 3 } as any));
} catch (e: any) { console.log('transaction({ retries }) ->', e.code); }
await run((db) => db.execute({ text: 'DROP TABLE dl', params: [] }));
await app.stop();
