// Observers: run inside a transaction before commit (not undone on rollback); creating-observer edits dropped by save();
// forceDelete/restore skip observers.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { createServiceToken } from '/home/user/strata/src/core/contracts/token.ts';
import { service } from '/home/user/strata/src/core/contracts/services.ts';
import { app } from './harness.ts';
const events: string[] = [];
const OBS = createServiceToken<any>('audit.postObserver');
class Post extends defineModel({ table: 'posts', fields: { id: field.number(), title: field.string(), slug: field.nullable(field.string()), deleted_at: field.nullable(field.timestamp()) }, softDeletes: true }) {
	static $fillable = ['title'] as const;
	static $timestamps = false;
	static $observers = [OBS];
}
const observer = {
	creating(m: any) { events.push(`creating ${m.get('title')}`); m.set('slug', 'slug-from-observer'); },
	created(m: any) { events.push(`created id=${m.id} (send welcome email here)`); },
	deleting(m: any) { events.push(`deleting ${m.id}`); },
	deleted(m: any) { events.push(`deleted ${m.id}`); },
};
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [Post] }, undefined,
	[service(OBS, { lifetime: 'application', dependencies: [], create: () => observer })]);
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, slug TEXT, deleted_at TEXT)', params: [] });
	const posts = db.model(Post);
	try {
		await db.transaction(async (tx) => {
			await tx.model(Post).create({ title: 'rolled back' });
			throw new Error('business failure');
		});
	} catch (e) { events.push(`tx threw: ${(e as Error).message}`); }
	console.log('rows after rollback:', await posts.query().withTrashed().count());
	const viaCreate = await posts.create({ title: 'via create' });
	const viaSave = posts.newRecord({}); viaSave.set('title', 'via save'); await viaSave.save();
	console.log('create() slug =', viaCreate.get('slug'), '| new+save() slug =', viaSave.get('slug'));
	await viaCreate.forceDelete();
	await viaSave.delete();
	await viaSave.restore();
});
console.log(events.join('\n'));
await a.close();
