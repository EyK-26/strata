import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), tenant_id: field.number() } }) {}
console.log('typeof Note.query =', typeof (Note as any).query, '| typeof Note.find =', typeof (Note as any).find);
try { (Note as any).query().where({ tenant_id: 1 }); } catch (e) { console.log('Note.query() ->', (e as Error).constructor.name, (e as Error).message); }
