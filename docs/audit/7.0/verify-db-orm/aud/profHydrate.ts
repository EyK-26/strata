import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class Order extends defineModel({ table: 'b_orders', fields: {
	id: field.number(), customer_id: field.number(), status: field.string(), total: field.string(),
	note: field.nullable(field.string()), meta: field.json<{ a: number; tags: string[] }>(), paid: field.boolean(), created_at: field.timestamp(),
} }) { static $guarded = [] as const; static $timestamps = false; }
const a = await app({ default: 'db', connections: { db: { driver: 'pgsql', url: 'postgresql://postgres:pw@localhost:5432/audit_verify_db_orm', max: 2 } }, models: [Order] });
await a.run(async (db) => { for (let i = 0; i < 3; i++) await db.model(Order).query().orderBy({ id: 'asc' }).get(); });
await a.close();
