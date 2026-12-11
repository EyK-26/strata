// An undefined filter value is dropped from the WHERE clause: find(undefined) returns the first row, and an
// ownership filter whose value is undefined returns every row.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Invoice extends defineModel({ table: 'invoices', fields: { id: field.number(), owner_id: field.number(), amount: field.number() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Invoice] }, (s) => sql.push(`${s.text} ${JSON.stringify(s.params)}`));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE invoices (id INTEGER PRIMARY KEY, owner_id INT, amount INT)', params: [] });
	await db.execute({ text: 'INSERT INTO invoices VALUES (1, 100, 5000), (2, 200, 7), (3, 300, 9)', params: [] });
	const params = new URLSearchParams(''); // e.g. a missing route/query parameter
	const id = (params.get('id') ?? undefined) as unknown as number;
	const session: { userId?: number } = {}; // e.g. an unauthenticated or partially loaded session
	sql.length = 0;
	console.log('find(undefined)                     ->', (await db.model(Invoice).find(id))?.toObject());
	console.log('findOrFail(undefined)               ->', (await db.model(Invoice).findOrFail(id)).toObject());
	console.log('where({owner_id: undefined}).get()  ->', (await db.model(Invoice).where({ owner_id: session.userId }).get()).map((m) => m.toObject()));
	console.log('repository().findById(undefined)    ->', await db.model(Invoice).repository().findById(id));
	console.log(sql.join('\n'));
});
await a.close();
