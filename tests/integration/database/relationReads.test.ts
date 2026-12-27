/**
 * What every relation kind reads and writes on PostgreSQL: bounded statements for single values,
 * whole writes, and related models (never raw rows) from every way of loading them.
 */
import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { SimpleCache } from '#core/cache/simpleCache';
import { SimpleCacheStore } from '#core/cache/simpleCacheStore';
import { createFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { defineModel, encrypted, field } from '#core/database/modelAuthoring';
import type { Database, DatabaseSession } from '#core/database/session';
import { stringifyForStorage } from '#core/runtime/storedValues';
import { enableTenantRlsSql, RLS_HELPER_SQL } from '#core/tenant/enableTenantRls';
import { runWithTenantDatabase } from '#core/tenant/tenantDatabaseScope';

import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';
import { createIsolatedPostgres } from '../../helpers/isolatedPostgres';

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
	first(): Promise<unknown>;
	count(): Promise<number>;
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
			const [found, first] = await sent(() => relation().first());

			expect([kind, found === null, /LIMIT 1\b/.test(first)]).toEqual([kind, false, true]);
			const [total, counted] = await sent(() => relation().count());

			expect([kind, /COUNT\(/i.test(counted)]).toEqual([kind, true]);
			// hasOne and morphOne count every row that could be the one.
			expect([kind, total]).toEqual([
				kind,
				kind === 'hasOne' || kind === 'morphOne' ? 3 : values.length,
			]);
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

type Statement = { text: string; params: readonly unknown[] };

const TENANT_TABLES = [
	'accounts',
	'authors',
	'posts',
	'comments',
	'tags',
	'author_tags',
	'images',
] as const;

/**
 * The blog of workspaces 1 and 2 under row-level security, read by the restricted role. Workspace
 * 2 holds rows that point at workspace 1's keys, and both have pivot rows that point across.
 */
async function withWorkspaces(
	work: (
		db: Database,
		sent: <T>(read: () => Promise<T>) => Promise<[T, Statement[]]>,
		rowsRead: (statements: readonly Statement[]) => Promise<number[]>,
	) => Promise<void>,
): Promise<void> {
	const database = await createIsolatedPostgres('relation_workspaces');

	const admin = new SQL({ url: database.url, max: 1 });

	try {
		await admin.unsafe(RLS_HELPER_SQL);

		for (const text of SCHEMA) {
			const name = /CREATE TABLE (\w+)/.exec(text)?.[1] ?? '';

			await admin.unsafe(text);
			await admin.unsafe(
				`ALTER TABLE ${name} ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT app_current_tenant_id()`,
			);
		}

		for (const name of TENANT_TABLES) {
			await admin.unsafe(enableTenantRlsSql(name));
		}

		await admin.unsafe(
			'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO strata_app; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO strata_app',
		);

		const restricted = new URL(process.env.APP_DATABASE_URL ?? '');

		restricted.pathname = new URL(database.url).pathname;

		let observed: Statement[] = [];

		await withBoundDatabase(
			{
				definition: {
					main: { url: restricted.href, max: 3 },
					models: [Account, Author, Post, Comment, Tag, Image],
					fieldKeys: () => keyring,
				},
				observe: (statement) => observed.push(statement),
			},
			async (_root, invoke) => {
				const inWorkspace = <T>(id: number, body: (tx: Database) => Promise<T>) =>
					invoke(
						(root, policy) =>
							runWithTenantDatabase(root, policy, { id, slug: `workspace-${id}` }, body),
						{
							kind: 'command',
							tenant: { id },
						},
					);

				for (const id of [1, 2]) {
					await inWorkspace(id, async (tx) => {
						const account = await tx
							.model(Account)
							.create({ password: 'hash', logins: id, ssn: 'ssn' });

						await tx.model(Author).create({ name: `author ${id}`, account_id: account.get('id') });
					});
				}

				// Author 1 and its posts, tags and images belong to workspace 1. Workspace 2 writes
				// rows that claim the same owner keys, and each workspace links across the pivot.
				for (const id of [1, 2]) {
					await inWorkspace(id, async (tx) => {
						for (const step of [1, 2, 3]) {
							const post = await tx.model(Post).create({ author_id: 1, title: `${id}.${step}` });

							await tx.model(Comment).create({ post_id: post.get('id'), body: `${id}.${step}` });
							await tx.model(Image).create({
								imageable_type: 'Author',
								imageable_id: 1,
								url: `${id}.${step}`,
							});
						}

						const tag = await tx.model(Tag).create({ name: `tag ${id}` });

						await tx.execute({
							text: 'INSERT INTO author_tags (author_id, tag_id) VALUES (1, $1), (1, $2)',
							params: [tag.get('id'), id === 1 ? 2 : 1],
						});
					});
				}

				await inWorkspace(1, async (tx) => {
					// Workspace 1's author 3 keys to workspace 2's account.
					await tx.model(Author).create({ name: 'author 3', account_id: 2 });

					const sent = async <T>(read: () => Promise<T>): Promise<[T, Statement[]]> => {
						observed = [];
						const result = await read();

						return [result, [...observed]];
					};

					const rowsRead = async (statements: readonly Statement[]) => {
						const counts: number[] = [];

						for (const { text, params } of statements) {
							counts.push((await tx.execute({ text, params: [...params] })).length);
						}

						return counts;
					};

					await work(tx, sent, rowsRead);
				});
			},
		);
	} finally {
		await admin.close();
		await database.drop();
	}
}

type AnyTerminals = {
	get(): Promise<unknown>;
	first(): Promise<unknown>;
	count(): Promise<number>;
	exists(): Promise<boolean>;
	pluck(column: string): Promise<unknown[]>;
	value(column: string): Promise<unknown>;
};

/** The rows each statement of a terminal returns. */
type Reads = Record<string, number[]>;

test('every relation kind and terminal reads a known number of rows, all of its own workspace', async () => {
	await withWorkspaces(async (db, sent, rowsRead) => {
		const author = await db.model(Author).findOrFail(1);

		const image = await db.model(Image).findOrFail(1);

		const owners = { author: () => db.model(Author).query().where({ id: 1 }), author1: author };

		type Name = 'posts' | 'latest' | 'account' | 'tags' | 'comments' | 'images' | 'avatar';

		const kinds: [Name, () => AnyTerminals, string, unknown[]][] = [
			['posts', () => author.posts(), 'title', ['1.1', '1.2', '1.3']],
			['latest', () => author.latest(), 'title', ['1.3']],
			['account', () => author.account(), 'logins', [1]],
			['tags', () => author.tags(), 'name', ['tag 1']],
			['comments', () => author.comments(), 'body', ['1.1', '1.2', '1.3']],
			['images', () => author.images(), 'url', ['1.1', '1.2', '1.3']],
			['avatar', () => author.avatar(), 'url', ['1.1']],
		];

		const measured: Record<string, Reads> = {};

		const run = async (relation: string, terminal: string, read: () => Promise<unknown>) => {
			const [result, statements] = await sent(read);

			measured[relation] ??= {};
			(measured[relation] as Reads)[terminal] = await rowsRead(statements);
			// Workspace 2's values never appear.
			expect([relation, terminal, JSON.stringify(result)]).not.toEqual([
				relation,
				terminal,
				expect.stringMatching(/2\.\d|tag 2/),
			]);

			return result;
		};

		for (const [name, relation, column, values] of kinds) {
			await run(name, 'get', () => relation().get());

			await run(name, 'first', () => relation().first());

			await run(name, 'count', () => relation().count());

			await run(name, 'exists', () => relation().exists());

			const plucked = (await run(name, 'pluck', () => relation().pluck(column))) as unknown[];

			expect([name, plucked.toSorted()]).toEqual([name, values]);
			await run(name, 'value', () => relation().value(column));
			await run(name, 'with', () => owners.author().with(name).get());
			await run(name, 'load', async () => {
				const fresh = await owners.author().first();

				await fresh?.load(name);

				return fresh?.loaded(name);
			});
		}

		await run('imageable', 'get', () => image.imageable().get());
		await run('imageable', 'first', () => image.imageable().first());
		await run('imageable', 'count', () => image.imageable().count());
		await run('imageable', 'exists', () => image.imageable().exists());
		await run('imageable', 'pluck', () => image.imageable().pluck('name'));
		await run('imageable', 'value', () => image.imageable().value('name'));
		await run('imageable', 'with', () =>
			db.model(Image).query().where({ id: 1 }).with('imageable').get(),
		);
		await run('imageable', 'load', async () => {
			const fresh = await db.model(Image).findOrFail(1);

			await fresh.load('imageable');

			return fresh.loaded('imageable');
		});

		// One statement for each lazy terminal and for one row or one value; an eager read adds the
		// owner's statement, and the pivot's for belongsToMany.
		const many = (rows: number): Reads => ({
			get: [rows],
			first: [1],
			count: [1],
			exists: [1],
			pluck: [rows],
			value: [1],
			with: [1, rows],
			load: [1, rows],
		});

		expect(measured).toEqual({
			posts: many(3),
			latest: many(1),
			account: many(1),
			// Workspace 1 links two tags, one of them of workspace 2.
			tags: { ...many(1), with: [1, 2, 1] },
			comments: many(3),
			images: many(3),
			avatar: many(1),
			imageable: many(1),
		});

		// An account of another workspace is not readable through a key that points at it.
		const other = await db.model(Author).findOrFail(3);

		expect(await other.account().get()).toBeNull();
		expect(await other.account().pluck('logins')).toEqual([]);
		expect(
			(await db.model(Author).query().where({ id: 3 }).with('account').first())?.loaded('account'),
		).toBeUndefined();
	});
}, 60_000);

test('query() gives every query method, and none of them reaches past the relation', async () => {
	await withBlog(async (db, statements) => {
		const author = await db.model(Author).findOrFail(1);

		const titles = async (query: { get(): Promise<Post[]> }) =>
			(await query.get()).map((post) => post.get('title'));

		// Posts 1 to 3 are author 1's; 4 and 5 are author 2's.
		expect(await titles(author.posts().query().whereIn('id', [3, 4]))).toEqual(['by 1']);
		expect(
			await titles(
				author.posts().query().where({ id: 1 }).orWhere({ id: 4 }).orderBy({ id: 'asc' }),
			),
		).toEqual(['by 1']);
		expect(await author.posts().query().orWhere({ author_id: 2 }).count()).toBe(0);
		expect(await author.tags().query().orWhere({ name: 'c' }).count()).toBe(1);
		expect(
			(
				await author
					.posts()
					.query()
					.keysetPaginate({ perPage: 2, orderBy: [{ column: 'id' }] })
			).data.length,
		).toBe(2);

		const page = await author.posts().paginate({ page: 2, perPage: 2 });

		expect(page.meta).toMatchObject({ total: 3, last_page: 2 });
		expect(page.links('/posts?sort=id').previous).toBe('/posts?sort=id&page=1');
		expect((await author.account().query().with('images').first())?.loaded('images')).toHaveLength(
			1,
		);
		expect(await author.posts().query().where({ title: 'by 2' }).exists()).toBe(false);

		const cursor = await db.model(Author).query().with('posts').cursorPaginate({ perPage: 1 });

		expect(cursor.data[0]?.loaded('posts')).toHaveLength(3);

		// Casts apply to plucked values, as they do on the model's own query.
		expect(await author.account().pluck('logins')).toEqual([3]);

		const unsaved = db.model(Author).newFromRecord({ name: 'new' }, false);

		statements.length = 0;
		expect(await unsaved.posts().count()).toBe(0);
		expect(await unsaved.posts().exists()).toBe(false);

		const none = await unsaved.posts().paginate({ page: 1, perPage: 5 });

		expect(none.data).toEqual([]);
		expect(none.meta).toEqual({ page: 1, per_page: 5, total: 0, last_page: 1 });
		expect(none.links('/posts')).toEqual({ previous: null, next: null, last: null });
		await expect(unsaved.posts().paginate({ page: 0, perPage: 5 })).rejects.toThrow('Page');
		expect(statements).toEqual([]);
		expect(await unsaved.posts().query().get()).toEqual([]);
		expect(await unsaved.posts().query().orWhere({ author_id: 2 }).count()).toBe(0);

		const image = await db.model(Image).findOrFail(1);

		image.set('imageable_type', 'Nothing');
		expect(() => image.imageable().query()).toThrow('names no related model');
		expect(await image.imageable().paginate({ page: 1, perPage: 5 })).toMatchObject({ data: [] });
	});
});

type Writable = {
	query(): {
		orWhere(where: { id: number }): unknown;
		update(changes: Record<string, string>): Promise<number>;
		delete(): Promise<number>;
	};
};

test('update() and delete() through query() write the owner’s rows and need no further where()', async () => {
	await withBlog(async (db, statements) => {
		const author = await db.model(Author).findOrFail(1);

		const image = await db.model(Image).findOrFail(1);

		const rows = async (table: string, column: string) =>
			(
				await db.execute<{ value: string }>({
					text: `SELECT ${column} AS value FROM ${table} ORDER BY id`,
					params: [],
				})
			).map((row) => row.value);

		const kinds: [string, () => Writable, string, string, number][] = [
			['hasMany', () => author.posts(), 'posts', 'title', 3],
			['belongsTo', () => author.account(), 'accounts', 'password', 1],
			['belongsToMany', () => author.tags(), 'tags', 'name', 3],
			['morphMany', () => author.images(), 'images', 'url', 3],
			['morphTo', () => image.imageable(), 'authors', 'name', 1],
		];

		for (const [kind, relation, table, column, owned] of kinds) {
			const before = await rows(table, column);

			expect([
				kind,
				await relation()
					.query()
					.update({ [column]: 'mine' }),
			]).toEqual([kind, owned]);
			const after = await rows(table, column);

			expect([kind, after.filter((value) => value === 'mine').length]).toEqual([kind, owned]);
			expect([kind, after.length]).toEqual([kind, before.length]);

			// A later orWhere() narrows within the owner's rows and reaches no other.
			const widened = relation().query();

			widened.orWhere({ id: 4 });
			expect([kind, (await widened.update({ [column]: 'again' })) <= owned]).toEqual([kind, true]);
		}

		for (const [kind, relation, table, column, owned] of kinds) {
			const before = await rows(table, column);

			expect([kind, await relation().query().delete()]).toEqual([kind, owned]);
			expect([kind, (await rows(table, column)).length]).toEqual([kind, before.length - owned]);
		}

		// An owner without a key has no rows: nothing is written.
		const loner = await db.model(Author).create({ name: 'Cyd', account_id: null as never });

		statements.length = 0;
		expect(await loner.account().query().update({ password: 'none' })).toBe(0);
		expect(await loner.account().query().delete()).toBe(0);
		expect(await rows('posts', 'title')).toEqual(['by 2', 'by 2']);
	});
});

test('a query narrowed by the caller’s relation where() still writes within the owner', async () => {
	await withBlog(async (db) => {
		const author = await db.model(Author).findOrFail(1);

		expect(await author.posts().where({ id: 1 }).query().update({ title: 'one' })).toBe(1);
		expect(await author.posts().where({ id: 4 }).query().delete()).toBe(0);
		expect(await author.posts().query().where({ id: 2 }).delete()).toBe(1);
	});
});

test('one-row, through, ordered and limited relation queries refuse what the guide says', async () => {
	await withBlog(async (db) => {
		const author = await db.model(Author).findOrFail(1);

		const page = { perPage: 2, orderBy: [{ column: 'id' as const }] };

		for (const relation of [() => author.latest(), () => author.avatar()]) {
			await expect(relation().query().keysetPaginate(page)).rejects.toThrow(
				'Keyset pagination does not accept',
			);
			await expect(relation().query().delete()).rejects.toThrow('Conditional writes do not');
		}

		await expect(author.comments().query().keysetPaginate(page)).rejects.toThrow(
			'Keyset pagination does not accept',
		);
		await expect(author.comments().query().delete()).rejects.toThrow('do not support joins');
		await expect(author.comments().query().update({ body: 'no' })).rejects.toThrow(
			'do not support joins',
		);
		await expect(author.posts().limit(1).query().keysetPaginate(page)).rejects.toThrow(
			'Keyset pagination does not accept',
		);
		await expect(author.posts().limit(1).query().delete()).rejects.toThrow('do not support limit');
		await expect(author.posts().orderBy({ id: 'desc' }).query().delete()).rejects.toThrow(
			'do not support orderBy',
		);

		for (const relation of [
			() => author.posts(),
			() => author.account(),
			() => author.tags(),
			() => author.images(),
		]) {
			expect((await relation().query().keysetPaginate(page)).data.length).toBeGreaterThan(0);
		}
	});
});
