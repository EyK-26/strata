// DBO-08: updateOrCreate race outside a transaction (no recovery path at all).
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Tag extends defineModel({ table: 'v_foc_tags', fields: { id: field.number(), name: field.string(), hits: field.number() } }) {
	static $fillable = ['name', 'hits'] as const; static $timestamps = false;
}
const raw = new SQL(URL);
await raw.unsafe(`DROP TABLE IF EXISTS v_foc_tags; CREATE TABLE v_foc_tags (id serial primary key, name text unique not null, hits int);
 CREATE OR REPLACE FUNCTION v_foc_delay() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$ LANGUAGE plpgsql;
 CREATE TRIGGER v_foc_delay BEFORE INSERT ON v_foc_tags FOR EACH ROW EXECUTE FUNCTION v_foc_delay();`);
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 4 } }, models: [Tag] });
const attempt = (label: string) => a.run((db) => db.model(Tag).updateOrCreate({ name: 'urgent' }, { hits: 1 }))
	.then((t: any) => `${label}: got id ${t.id}`, (e) => `${label}: REJECTED ${(e as Error).message}`);
console.log('updateOrCreate outside a transaction:', await Promise.all([attempt('A'), attempt('B')]));
await a.close();
await raw.unsafe('DROP TABLE v_foc_tags; DROP FUNCTION v_foc_delay'); await raw.close();
