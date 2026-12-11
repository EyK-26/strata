// Verifies: defineModel({ scopes }) already gives a fail-closed tenant scope on model reads.
import { BaseRepository } from '/home/user/strata/src/core/database/baseRepository';
import { defineModel, defineRepository } from '/home/user/strata/src/core/database/definitions';
import { Model } from '/home/user/strata/src/core/database/model';
import { defineTable } from '/home/user/strata/src/core/database/table';
import { currentTenantId, runWithTenant } from '/home/user/strata/src/core/tenant/tenantContext';
import { withBoundDatabase } from '/home/user/strata/tests/helpers/boundRepositoryHarness';

type Row = { id: number; tenant_id: number; label: string };
const table = defineTable<Row, 'id'>({ name: 'notes', primaryKey: 'id', columns: ['id', 'tenant_id', 'label'] });
const repository = defineRepository({ name: 'notes', table, dependencies: [], create: (b) => new BaseRepository(b) });
class Note extends Model<Row, 'id'> {}
const Notes = defineModel({ name: 'Note', repository, dependencies: [], attributes: {},
  scopes: [(q) => q.where({ tenant_id: currentTenantId() })], construct: (s, b) => new Note(s, b) });

await withBoundDatabase({ definition: { default: 'main', connections: { main: { driver: 'sqlite', filename: ':memory:' } }, repositories: [repository], models: [Notes] } }, async (db) => {
  await db.execute({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, tenant_id INTEGER, label TEXT)', params: [] });
  await db.execute({ text: "INSERT INTO notes VALUES (1, 1, 't1'), (2, 2, 't2'), (3, 2, 't2b')", params: [] });
  await runWithTenant({ id: 1, slug: 'a' }, async () => {
    console.log('tenant 1 query().get():', (await db.model(Notes).query().get()).map((r: any) => r.id));
    console.log('tenant 1 where({id:2}).get():', (await db.model(Notes).where({ id: 2 }).get()).map((r: any) => r.id));
    console.log('tenant 1 query().count():', await db.model(Notes).query().count());
    console.log('tenant 1 orWhere({id:2}) escape:', (await db.model(Notes).query().orWhere({ id: 2 }).get()).map((r: any) => r.id));
  });
  await runWithTenant({ id: 1, slug: "a" }, async () => {
    const m: any = db.model(Notes);
    for (const name of ["find", "findOrFail", "first"]) { try { const r = name === "first" ? await m.where({ id: 2 }).first() : await m[name](2); console.log(`tenant 1 ${name}(2):`, r ? r.id : r); } catch (e) { console.log(`tenant 1 ${name}(2) ->`, (e as Error).message); } }
    try { const n = await m.query().where({ id: 2 }).update?.({ label: "x" }); console.log("tenant 1 query().where({id:2}).update ->", n); } catch (e) { console.log("query update ->", (e as Error).message); }
    try { const c: any = await m.create({ label: "new" }); console.log("create without tenant_id -> tenant_id =", c.tenant_id ?? c.get?.("tenant_id")); } catch (e) { console.log("create ->", (e as Error).message); }
  });
  try { await db.model(Notes).query().get(); console.log('no tenant: unscoped!'); } catch (e) { console.log('no tenant context ->', (e as Error).message); }
});
