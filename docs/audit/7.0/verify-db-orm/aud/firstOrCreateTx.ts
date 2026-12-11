// firstOrCreate's unique-violation recovery re-reads on the same Postgres transaction, which is aborted.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Tag extends defineModel({ table: 'foc_tags', fields: { id: field.number(), name: field.string() } }) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
}
const raw = new SQL(URL);
await raw.unsafe('DROP TABLE IF EXISTS foc_tags; CREATE TABLE foc_tags (id serial primary key, name text unique not null)');
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 4 } }, models: [Tag] });
// Simulate the race deterministically: the competing insert commits after our SELECT and before our INSERT.
// We do this by making the row appear between the lookup and create: insert from another connection inside a 'retrieved'-free window
// using a BEFORE INSERT trigger is overkill; instead, run two transactions concurrently with a lock that orders them.
await raw.unsafe(`CREATE OR REPLACE FUNCTION foc_delay() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$ LANGUAGE plpgsql;
  CREATE TRIGGER foc_delay BEFORE INSERT ON foc_tags FOR EACH ROW EXECUTE FUNCTION foc_delay();`);
const attempt = (label: string) => a.run((db) => db.transaction(async (tx) => {
	const t = await tx.model(Tag).firstOrCreate({ name: 'urgent' });
	return `${label}: got id ${t.id}`;
})).catch((e) => `${label}: REJECTED ${(e as Error).message} | cause: ${String((e as any)?.cause?.message ?? (e as any)?.cause ?? '')}`);
console.log(await Promise.all([attempt('A'), attempt('B')]));
// Outside a transaction the same race recovers:
await raw.unsafe('DELETE FROM foc_tags');
const outside = (label: string) => a.run((db) => db.model(Tag).firstOrCreate({ name: 'urgent' }).then((t) => `${label}: got id ${t.id}`, (e) => `${label}: REJECTED ${e.message}`));
console.log(await Promise.all([outside('C'), outside('D')]));
await a.close();
await raw.unsafe('DROP TABLE foc_tags; DROP FUNCTION foc_delay');
await raw.close();
