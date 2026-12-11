// Counts execution operations (binding.run / session.execute) entered per ORM call.
import { createDatabaseBindings } from '/home/user/strata/src/core/database/bindings.ts';
import { DATABASE_SESSION_TOKEN } from '/home/user/strata/src/core/database/tokens.ts';
import { createApplication } from '/home/user/strata/src/core/runtime/application.ts';
import { service } from '/home/user/strata/src/core/contracts/services.ts';
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
class Note extends defineModel({ table: 'notes', fields: { id: field.number(), body: field.string() } }) {
	static $guarded = [] as const; static $timestamps = false;
	tags() { return this.hasMany(Tag, 'note_id'); }
}
class Tag extends defineModel({ table: 'tags', fields: { id: field.number(), note_id: field.number() } }) { static $guarded = [] as const; static $timestamps = false; }
let ops = 0; let sqls = 0;
const services = createDatabaseBindings({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Note, Tag] }).map((d: any) =>
	d.token === DATABASE_SESSION_TOKEN ? service(d.token, { lifetime: 'execution', dependencies: d.dependencies, create: (m: any, p: any, c: any, operations: any, o: any) =>
		d.create(m, p, c, { ...operations, operation: (w: any) => { ops++; return operations.operation(w); } }, o) }) : d);
const app = createApplication({ providers: [], services });
await app.start();
await app.run(async (scope: any) => {
	const db = scope.resolve(DATABASE_SESSION_TOKEN);
	const exec = db.execute.bind(db);
	await exec({ text: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)', params: [] });
	await exec({ text: 'CREATE TABLE tags (id INTEGER PRIMARY KEY, note_id INT)', params: [] });
	await exec({ text: "INSERT INTO notes VALUES (1,'a'),(2,'b')", params: [] });
	await exec({ text: 'INSERT INTO tags (note_id) VALUES (1),(1),(2)', params: [] });
	const m = async (label: string, fn: () => Promise<unknown>) => { ops = 0; await fn(); console.log(`${label.padEnd(40)} ${ops} execution operations (1 SQL statement each except noted)`); };
	await m('session.execute(select)', () => exec({ text: 'SELECT 1', params: [] }));
	await m('repository().findById(1)', () => db.model(Note).repository().findById(1));
	await m('model.find(1)', () => db.model(Note).find(1));
	const n = await db.model(Note).find(1);
	await m('model.update({body})', () => n.update({ body: 'z' }));
	await m('model.create({body})', () => db.model(Note).create({ body: 'c' }));
	await m("query().with('tags').get() (2 SQL)", () => db.model(Note).query().with('tags').get());
});
await app.stop();
