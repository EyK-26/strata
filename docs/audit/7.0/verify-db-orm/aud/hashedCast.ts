// 'hashed' cast trusts any value that merely starts with a bcrypt/argon2 prefix and stores it verbatim.
import { defineModel, field } from '/home/user/strata/src/core/database/model.ts';
import { app } from './harness.ts';
class User extends defineModel({ table: 'h_users', fields: { id: field.number(), email: field.string(), password: field.string() } }) {
	static $fillable = ['email', 'password'] as const; static $timestamps = false; static $casts = { password: 'hashed' } as const;
}
const a = await app({ default: 'db', connections: { db: { driver: 'sqlite', filename: ':memory:' } }, models: [User] });
await a.run(async (db) => {
	await db.execute({ text: 'CREATE TABLE h_users (id INTEGER PRIMARY KEY, email TEXT, password TEXT)', params: [] });
	await db.model(User).create({ email: 'a@x', password: 'correct horse' });
	await db.model(User).create({ email: 'b@x', password: '$2b$my-plaintext-password' });
	await db.model(User).create({ email: 'c@x', password: '$argon2id$x' });
	console.log(await db.execute({ text: 'SELECT email, password FROM h_users', params: [] }));
	try { console.log('verify plaintext-stored:', await Bun.password.verify('$2b$my-plaintext-password', '$2b$my-plaintext-password')); } catch (e) { console.log('Bun.password.verify on stored value throws:', (e as Error).message); }
});
await a.close();
