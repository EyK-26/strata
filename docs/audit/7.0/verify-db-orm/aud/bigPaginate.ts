// Offset pagination cost on a 2M-row table: every page runs COUNT(*), deep pages scan the offset.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { SQL } from 'bun';
import { app } from './harness.ts';
const URL = 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm';
class Event extends defineModel({ table: 'big_events', fields: { id: field.number(), kind: field.string(), payload: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
}
const N = 2_000_000;
const raw = new SQL(URL);
const n = await raw.unsafe(`SELECT count(*) AS n FROM big_events`).then((r: any) => r[0].n, () => 0);
if (Number(n) !== N) await raw.unsafe(`DROP TABLE IF EXISTS big_events; CREATE TABLE big_events (id serial primary key, kind text, payload text);
  INSERT INTO big_events (kind, payload) SELECT CASE WHEN g % 3 = 0 THEN 'a' ELSE 'b' END, repeat('x', 80) FROM generate_series(1, ${N}) g;`); await raw.unsafe(`VACUUM ANALYZE big_events`);
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: URL, max: 2 } }, models: [Event] });
await a.run(async (db) => {
	const t = async (label: string, fn: () => Promise<unknown>) => { await fn(); const s = performance.now(); await fn(); console.log(`${label.padEnd(52)} ${(performance.now() - s).toFixed(0).padStart(6)} ms`); };
	await t('paginate page 1 (perPage 50)', () => db.model(Event).query().orderBy({ id: 'asc' }).paginate({ page: 1, perPage: 50 }));
	await t('paginate page 20000 (offset 999950)', () => db.model(Event).query().orderBy({ id: 'asc' }).paginate({ page: 20000, perPage: 50 }));
	await t("paginate where kind='a' page 1", () => db.model(Event).query().where({ kind: 'a' }).orderBy({ id: 'asc' }).paginate({ page: 1, perPage: 50 }));
	await t('count() alone', () => db.model(Event).query().count());
	let cursor: any; const first = await db.model(Event).query().keysetPaginate({ perPage: 50, orderBy: [{ column: 'id', direction: 'asc' }] });
	await t('keysetPaginate page 1', () => db.model(Event).query().keysetPaginate({ perPage: 50, orderBy: [{ column: 'id', direction: 'asc' }] }));
	cursor = { version: 1, order: [{ column: 'id', direction: 'asc' }], values: ['999950'] };
	await t('keysetPaginate after id 999950', () => db.model(Event).query().keysetPaginate({ perPage: 50, orderBy: [{ column: 'id', direction: 'asc' }], cursor }));
	void first;
});
await a.close(); await raw.close();
