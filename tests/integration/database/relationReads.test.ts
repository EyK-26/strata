/**
 * What every relation kind reads and writes on PostgreSQL: bounded statements for single values,
 * whole writes, and related models (never raw rows) from every way of loading them.
 */
import { expect, test } from 'bun:test';

import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { createFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { defineModel, encrypted, field } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { stringifyForStorage } from '#core/runtime/storedValues';

import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

class Account extends defineModel({
	table: 'accounts',
	fields: {
		id: field.number(),
		password: field.string(),
		logins: field.json<number>(),
		ssn: encrypted(),
	},
}) {
	static $guarded: string[] = [];
	static $hidden: string[] = ['password', 'ssn'];

	images() {
		return this.morphMany(Image, 'imageable');
	}
}

class Author extends defineModel({
	table: 'authors',
	fields: { id: field.number(), name: field.string(), account_id: field.number() },
}) {
	static $guarded: string[] = [];

	account() {
		return this.belongsTo(Account, 'account_id');
	}

	posts() {
		return this.hasMany(Post, 'author_id');
	}

	latest() {
		return this.hasOne(Post, 'author_id').latestOfMany();
	}

	tags() {
		return this.belongsToMany(Tag, 'author_tags', 'author_id', 'tag_id');
	}

	comments() {
		return this.hasManyThrough(Comment, Post, 'author_id', 'post_id');
	}

	images() {
		return this.morphMany(Image, 'imageable');
	}

	avatar() {
		return this.morphOne(Image, 'imageable');
	}
}

class Post extends defineModel({
	table: 'posts',
	fields: { id: field.number(), author_id: field.number(), title: field.string() },
}) {
	static $guarded: string[] = [];
}

class Comment extends defineModel({
	table: 'comments',
	fields: { id: field.number(), post_id: field.number(), body: field.string() },
}) {
	static $guarded: string[] = [];
}

class Tag extends defineModel({
	table: 'tags',
	fields: { id: field.number(), name: field.string() },
}) {
	static $guarded: string[] = [];
}

class Image extends defineModel({
	table: 'images',
	fields: {
		id: field.number(),
		imageable_type: field.string(),
		imageable_id: field.number(),
		url: field.string(),
	},
}) {
	static $guarded: string[] = [];

	imageable() {
		return this.morphTo({ Author, Account }, 'imageable');
	}
}

const keyring = createFieldEncryptionKeyring({
	activeKeyId: 'first',
	encryptionKeys: { first: Buffer.alloc(32, 17) },
	lookupKey: Buffer.alloc(32, 51),
});

const SCHEMA = [
	'CREATE TABLE accounts (id SERIAL PRIMARY KEY, password TEXT NOT NULL, logins JSONB NOT NULL, ssn TEXT NOT NULL)',
	'CREATE TABLE authors (id SERIAL PRIMARY KEY, name TEXT NOT NULL, account_id INTEGER)',
	"CREATE TABLE posts (id SERIAL PRIMARY KEY, author_id INTEGER NOT NULL, title TEXT NOT NULL CHECK (title <> ''))",
	'CREATE TABLE comments (id SERIAL PRIMARY KEY, post_id INTEGER NOT NULL, body TEXT NOT NULL)',
	'CREATE TABLE tags (id SERIAL PRIMARY KEY, name TEXT NOT NULL)',
	'CREATE TABLE author_tags (author_id INTEGER NOT NULL, tag_id INTEGER NOT NULL CHECK (tag_id < 100))',
	'CREATE TABLE images (id SERIAL PRIMARY KEY, imageable_type TEXT NOT NULL, imageable_id INTEGER NOT NULL, url TEXT NOT NULL)',
];

async function withBlog(
	work: (db: DatabaseSession, statements: string[]) => Promise<void>,
): Promise<void> {
	const statements: string[] = [];

	await withIsolatedBoundDatabase(
		'relation_reads',
		{
			definition: {
				default: 'main',
				models: [Account, Author, Post, Comment, Tag, Image],
				fieldKeys: () => keyring,
			},
			observe: (statement) => statements.push(statement.text),
		},
		async (db) => {
			for (const text of SCHEMA) {
				await db.execute({ text, params: [] });
			}

			const account = await db
				.model(Account)
				.create({ password: 'secret-hash', logins: 3, ssn: 'ssn-plaintext' });

			const author = await db.model(Author).create({ name: 'Ada', account_id: account.get('id') });

			await db.model(Author).create({ name: 'Bob', account_id: account.get('id') });

			for (const author_id of [1, 1, 1, 2, 2]) {
				const post = await db.model(Post).create({ author_id, title: `by ${author_id}` });

				await db.model(Comment).create({ post_id: post.get('id'), body: 'hello' });
				await db.model(Image).create({
					imageable_type: 'Author',
					imageable_id: author_id,
					url: `u${post.get('id')}`,
				});
			}

			await db
				.model(Image)
				.create({ imageable_type: 'Account', imageable_id: account.get('id'), url: 'id' });

			for (const name of ['a', 'b', 'c']) {
				const tag = await db.model(Tag).create({ name });

				await author.tags().attach(tag.get('id'));
			}

			statements.length = 0;
			await work(db, statements);
		},
	);
}

type Terminals = {
	first?(): Promise<unknown>;
	count?(): Promise<number>;
	pluck(column: string): Promise<unknown[]>;
	value(column: string): Promise<unknown>;
};

test('every relation kind reads single values, counts and columns with one bounded statement', async () => {
	await withBlog(async (db, statements) => {
		const author = await db.model(Author).findOrFail(1);

		const image = await db.model(Image).findOrFail(1);

		// relation, a column of the related table, the values, whether many rows can match
		const kinds: [string, () => Terminals, string, unknown[], boolean][] = [
			['hasMany', () => author.posts(), 'title', ['by 1', 'by 1', 'by 1'], true],
			['hasOne', () => author.latest(), 'title', ['by 1'], false],
			['belongsTo', () => author.account(), 'logins', [3], false],
			['belongsToMany', () => author.tags(), 'name', ['a', 'b', 'c'], true],
			['hasManyThrough', () => author.comments(), 'body', ['hello', 'hello', 'hello'], true],
			['morphMany', () => author.images(), 'url', ['u1', 'u2', 'u3'], true],
			['morphOne', () => author.avatar(), 'url', ['u1'], false],
			['morphTo', () => image.imageable(), 'name', ['Ada'], false],
		];

		for (const [kind, relation, column, values, many] of kinds) {
			const sent = async <T>(read: () => Promise<T>): Promise<[T, string]> => {
				statements.length = 0;
				const result = await read();

				// Membership reads and transaction control are not reads of the related table.
				const [statement, ...rest] = statements;

				expect([kind, rest]).toEqual([kind, []]);

				return [result, statement ?? ''];
			};

			const select = /^SELECT .*? FROM/s;

			const [plucked, pluck] = await sent(() => relation().pluck(column));

			expect([kind, plucked.toSorted()]).toEqual([kind, values]);
			expect([kind, pluck.match(select)?.[0].includes('"id"')]).toEqual([kind, false]);
			expect([kind, /LIMIT 1\b/.test(pluck)]).toEqual([
				kind,
				!many && kind !== 'belongsTo' && kind !== 'morphTo',
			]);
			const [, value] = await sent(() => relation().value(column));

			expect([kind, /LIMIT 1\b/.test(value)]).toEqual([kind, true]);
			expect([kind, value.match(select)?.[0].includes('"id"')]).toEqual([kind, false]);
			const { first, count } = relation();

			if (first) {
				const [found, statement] = await sent(() => first.call(relation()));

				expect([kind, found === null, /LIMIT 1\b/.test(statement)]).toEqual([kind, false, true]);
			}

			if (count) {
				const [total, statement] = await sent(() => count.call(relation()));

				expect([kind, /COUNT\(/i.test(statement)]).toEqual([kind, true]);
				// hasOne and morphOne count every row that could be the one.
				expect([kind, total]).toEqual([
					kind,
					kind === 'hasOne' || kind === 'morphOne' ? 3 : values.length,
				]);
			}
		}
	});
});

test('an eager hasOne and morphOne load at most one row per owner', async () => {
	await withBlog(async (db, statements) => {
		for (const [name, table] of [
			['latest', 'posts'],
			['avatar', 'images'],
		] as const) {
			statements.length = 0;
			const authors = await db.model(Author).query().with(name).get();

			const related = statements.filter((text) => text.includes(`"${table}"`));

			expect(related).toHaveLength(1);
			expect(related[0]).toContain('ROW_NUMBER()');
			expect(authors.map((author) => author.loaded(name) !== undefined)).toEqual([true, true]);
		}
	});
});

test('createMany and belongsToMany create write everything or nothing, in input order', async () => {
	await withBlog(async (db) => {
		const author = await db.model(Author).findOrFail(1);

		const posts = () => db.model(Post).query().count();

		await expect(
			author.posts().createMany([{ title: 'one' }, { title: '' }, { title: 'three' }]),
		).rejects.toThrow();
		expect(await posts()).toBe(5);

		const titles = Array.from({ length: 12 }, (_, index) => `ordered ${index}`);

		const created = await author.posts().createMany(titles.map((title) => ({ title })));

		expect(created.map((post) => post.get('title'))).toEqual(titles);
		const ids = created.map((post) => Number(post.id));

		expect(ids).toEqual(ids.toSorted((a, b) => a - b));
		// Records written in the transaction stay usable after it.
		await created[0]?.set('title', 'renamed').save();

		// The pivot refuses the fourth hundred, after the tag itself was inserted.
		await db.execute({ text: "SELECT setval('tags_id_seq', 200)", params: [] });
		await expect(author.tags().create({ name: 'orphan' })).rejects.toThrow();
		expect(await db.model(Tag).query().where({ name: 'orphan' }).count()).toBe(0);

		// Inside a caller's transaction only the failed write is undone.
		await db.transaction(async (tx) => {
			const mine = await tx.model(Author).findOrFail(1);

			await tx.model(Post).create({ author_id: 1, title: 'kept' });
			await expect(mine.tags().create({ name: 'orphan' })).rejects.toThrow();
			await expect(mine.posts().createMany([{ title: 'x' }, { title: '' }])).rejects.toThrow();
		});
		expect(await posts()).toBe(5 + titles.length + 1);
		expect(await db.model(Tag).query().count()).toBe(3);
	});
});

type LoadedOwner = { loaded<T>(name: string): T | undefined; toObject(): object };

const PUBLIC_ACCOUNT = { id: 1, logins: 3 };

test('every way of loading a relation yields related models and keeps rows out of attributes', async () => {
	await withBlog(async (db) => {
		const images = () => db.model(Image).query().where({ url: 'id' });

		const lazy = await images().get();

		await lazy[0]?.load('imageable');
		const missing = await images().get();

		await missing[0]?.loadMissing('imageable');
		const authorImages = await db.model(Image).query().where({ url: 'u1' }).get();

		await authorImages[0]?.load('imageable.account');

		const loaded: [string, LoadedOwner | undefined, string][] = [
			['with', (await images().with('imageable').first()) ?? undefined, 'imageable'],
			['load', lazy[0], 'imageable'],
			['loadMissing', missing[0], 'imageable'],
			[
				'nested with',
				(
					await db.model(Image).query().where({ url: 'u1' }).with('imageable.account').first()
				)?.loaded<Author>('imageable'),
				'account',
			],
			['nested load', authorImages[0]?.loaded<Author>('imageable'), 'account'],
			[
				'belongsTo',
				(await db.model(Author).query().with('account').first()) ?? undefined,
				'account',
			],
		];

		const store = new SimpleCacheStore(new SimpleCache());

		for (const [way, owner, name] of loaded) {
			if (!owner) {
				throw new Error(`Nothing loaded by ${way}.`);
			}

			const account = owner.loaded<Account>(name);

			expect([
				way,
				account instanceof Account,
				account?.get('ssn'),
				account?.get('logins'),
			]).toEqual([way, true, 'ssn-plaintext', 3]);
			expect([way, JSON.parse(JSON.stringify(owner))[name]]).toEqual([way, PUBLIC_ACCOUNT]);
			expect([way, Object.keys(owner.toObject()).includes(name)]).toEqual([way, false]);
			await expect(store.set('owner', { owner })).rejects.toThrow('encrypted columns');
			// The guard of the Redis cache and the outbox.
			expect(() => stringifyForStorage({ owner }, 'the outbox')).toThrow('encrypted columns');
		}

		const author = await db
			.model(Author)
			.query()
			.with('posts', 'latest', 'tags', 'comments', 'images', 'avatar')
			.first();

		expect(Object.keys(author?.toObject() ?? {})).toEqual(['id', 'name', 'account_id']);
		expect(author?.loaded<Post[]>('posts')?.[0]).toBeInstanceOf(Post);
	});
});
