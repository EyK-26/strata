// A transformQuery hook (the framework's own tests use it for tenant scoping) is applied to reads but not to
// by-id writes, conditional writes or relation existence subqueries.
import { BaseRepository } from '/home/user/strata/src/core/database/baseRepository.ts';
import { defineRepository } from '/home/user/strata/src/core/database/definitions.ts';
import { defineTable } from '/home/user/strata/src/core/database/table.ts';
import { app } from './harness.ts';
type Doc = { id: number; tenant_id: number; title: string };
const table = defineTable<Doc, 'id'>({ name: 'docs', primaryKey: 'id', columns: ['id', 'tenant_id', 'title'] });
const Docs = defineRepository({
	name: 'docs.tenant7', table, dependencies: [],
	hooks: { transformQuery: (plan) => ({ ...plan, where: { ...(plan.where ?? {}), tenant_id: 7 } }) },
	create: (binding) => new BaseRepository(binding),
});
const sql: string[] = [];
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, repositories: [Docs] }, (s) => sql.push(s.text));
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE docs (id INTEGER PRIMARY KEY, tenant_id INT, title TEXT)', params: [] });
	await db.execute({ text: "INSERT INTO docs VALUES (1, 7, 'mine'), (2, 8, 'other tenant'), (3, 8, 'other tenant 2'), (4, 8, 'other 3')", params: [] });
	const docs = db.repository(Docs);
	console.log('findById(2)            ->', await docs.findById(2));
	console.log('count()                ->', await docs.count());
	console.log('updateById(2)          ->', await docs.updateById(2, { title: 'overwritten' }));
	console.log('query({id:3}).update   ->', await docs.query().where({ id: 3 }).update({ title: 'overwritten' }), 'row(s)');
	console.log('deleteById(4)          ->', await docs.deleteById(4));
	console.log('table now:', await db.execute({ text: 'SELECT * FROM docs ORDER BY id', params: [] }));
});
console.log(sql.filter((s) => /^(UPDATE|DELETE|SELECT)/.test(s)).join('\n'));
await a.close();
