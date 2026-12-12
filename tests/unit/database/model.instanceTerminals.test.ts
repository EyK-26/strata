import { describe, expect, test } from 'bun:test';

import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	type BoundModel,
	defineModel,
	defineRepository,
	type ModelObserver,
} from '@getstrata/core/database/definitions';
import { createModel, Model } from '@getstrata/core/database/model';
import { belongsToMany, hasOne } from '@getstrata/core/database/relationships';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

import { createBoundModel, getRepositoryBinding } from '../../../src/core/database/ormRuntime';
import { withIsolatedBoundDatabase } from '../../helpers/isolatedBoundDatabase';

type Post = { id: number; title: string; subject_type: string | null; subject_id: number | null };

type Profile = { id: number; post_id: number; bio: string };

type Tag = { id: number; name: string };

type Shelf = { id: number; label: string; deleted_at: string | null };

const postTable = defineTable<Post, 'id'>({
	name: 'posts',
	primaryKey: 'id',
	columns: ['id', 'title', 'subject_type', 'subject_id'],
});

const profileTable = defineTable<Profile, 'id'>({
	name: 'profiles',
	primaryKey: 'id',
	columns: ['id', 'post_id', 'bio'],
});

const tagTable = defineTable<Tag, 'id'>({
	name: 'tags',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

const shelfTable = defineTable<Shelf, 'id'>({
	name: 'shelves',
	primaryKey: 'id',
	columns: ['id', 'label', 'deleted_at'],
	softDeletes: true,
});

const subjectCalls: string[] = [];

class PostEntity extends Model<Post, 'id'> {
	subject() {
		const relation = this.morphTo({ post: () => PostDefinition }, 'subject');

		subjectCalls.push('subject');

		return relation;
	}
}

class ShelfEntity extends Model<Shelf, 'id'> {}

const posts = defineRepository({
	name: 'posts',
	table: postTable,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const profiles = defineRepository({
	name: 'profiles',
	table: profileTable,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const tags = defineRepository({
	name: 'tags',
	table: tagTable,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const shelves = defineRepository({
	name: 'shelves',
	table: shelfTable,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

const PostObserver = createServiceToken<ModelObserver<PostEntity>>('instance-terminal-post');

const PostDefinition = defineModel({
	name: 'Post',
	repository: posts,
	dependencies: [],
	attributes: { fillable: ['title'], timestamps: false },
	observers: [PostObserver],
	construct: (state, binding) => new PostEntity(state, binding),
});

const ShelfDefinition = defineModel({
	name: 'Shelf',
	repository: shelves,
	dependencies: [],
	attributes: { fillable: ['label'], timestamps: false },
	construct: (state, binding) => new ShelfEntity(state, binding),
});

type Posts = BoundModel<Post, 'id', PostEntity>;

async function findPost(Posts: Posts, id: number): Promise<PostEntity> {
	const post = await Posts.find(id);

	if (!post) {
		throw new Error(`Fixture post ${id} is missing.`);
	}

	return post;
}

async function fixture(
	work: (db: DatabaseSession, Posts: Posts) => Promise<void>,
	observer: ModelObserver<PostEntity> = {},
) {
	await withIsolatedBoundDatabase(
		'b1_terminals',
		{
			definition: {
				default: 'main',
				repositories: [posts, profiles, tags, shelves],
				models: [PostDefinition, ShelfDefinition],
			},
			services: [valueService(PostObserver, observer)],
		},
		async (db) => {
			for (const text of [
				'CREATE TABLE posts (id SERIAL PRIMARY KEY, title TEXT NOT NULL, subject_type TEXT, subject_id INTEGER)',
				'CREATE TABLE profiles (id SERIAL PRIMARY KEY, post_id INTEGER NOT NULL, bio TEXT NOT NULL)',
				'CREATE TABLE tags (id SERIAL PRIMARY KEY, name TEXT NOT NULL)',
				'CREATE TABLE post_tag (post_id INTEGER NOT NULL, tag_id INTEGER NOT NULL)',
				'CREATE TABLE shelves (id SERIAL PRIMARY KEY, label TEXT NOT NULL, deleted_at TEXT)',
				"INSERT INTO posts (id, title, subject_type, subject_id) VALUES (1, 'first', NULL, NULL), (2, 'second', 'post', 1), (3, 'third', NULL, NULL)",
				"INSERT INTO profiles (id, post_id, bio) VALUES (10, 1, 'one'), (11, 1, 'two')",
				"INSERT INTO tags (id, name) VALUES (20, 'red'), (21, 'blue'), (22, 'green')",
				'INSERT INTO post_tag (post_id, tag_id) VALUES (1, 20), (1, 21), (2, 22)',
				"INSERT INTO shelves (id, label, deleted_at) VALUES (1, 'live', NULL), (2, 'gone', '2026-01-01')",
				// Explicit ids leave the sequences behind; continue after the highest, as an integer key would.
				...['posts', 'profiles', 'tags', 'shelves'].map(
					(name) =>
						`SELECT setval(pg_get_serial_sequence('${name}', 'id'), (SELECT MAX(id) FROM ${name}))`,
				),
			]) {
				await db.execute({ text, params: [] });
			}

			await work(db, db.model(PostDefinition) as Posts);
		},
	);
}

describe('instance relation loaders', () => {
	test('loadHasOne attaches the first related row or undefined', async () => {
		await fixture(async (db, Posts) => {
			const relation = hasOne<Post, Profile, 'id', 'post_id'>({
				name: 'profile',
				localKey: 'id',
				foreignKey: 'post_id',
			});

			const first = await (
				await findPost(Posts, 1)
			).loadHasOne('profile', relation, db.repository(profiles), { orderBy: { id: 'desc' } });

			expect(first.profile).toEqual({ id: 11, post_id: 1, bio: 'two' });

			const third = await (
				await findPost(Posts, 3)
			).loadHasOne('profile', relation, db.repository(profiles));

			expect(third.profile).toBeUndefined();
		});
	});

	test('loadBelongsToMany resolves pivot rows and handles an empty pivot', async () => {
		await fixture(async (db, Posts) => {
			const relation = belongsToMany<Post, Tag, Record<string, unknown>, 'id', 'id'>({
				name: 'tags',
				pivotTable: 'post_tag',
				parentKey: 'id',
				relatedKey: 'id',
				foreignPivotKey: 'post_id',
				relatedPivotKey: 'tag_id',
			});

			const tagged = await (
				await findPost(Posts, 1)
			).loadBelongsToMany('tags', relation as never, db.repository(tags), {
				orderBy: { id: 'asc' },
			});

			expect((tagged.tags as Tag[]).map((tag) => tag.name).sort()).toEqual(['blue', 'red']);

			const untagged = await (
				await findPost(Posts, 3)
			).loadBelongsToMany('tags', relation as never, db.repository(tags));

			expect(untagged.tags).toEqual([]);
		});
	});
});

describe('morphTo', () => {
	test('resolves lazy targets through the named morph columns', async () => {
		await fixture(async (_db, Posts) => {
			const post = await findPost(Posts, 2);

			expect((await post.subject().get())?.get('title')).toBe('first');
			expect(subjectCalls).toContain('subject');
		});
	});

	test('rejects a missing or blank morph name instead of guessing columns', async () => {
		await fixture(async (_db, Posts) => {
			const post = await findPost(Posts, 2);

			const morphTo = Reflect.get(post, 'morphTo') as (...args: unknown[]) => unknown;

			for (const name of [undefined, '', '  ']) {
				expect(() => morphTo.call(post, { post: () => PostDefinition }, name)).toThrow(
					'PostEntity.morphTo() requires a morph name.',
				);
			}
		});
	});
});

describe('instance writes', () => {
	test('makeVisible without keys keeps the configured visibility', async () => {
		await fixture(async (_db, Posts) => {
			const post = await findPost(Posts, 1);

			expect(post.makeVisible()).toBe(post);
			expect(post.toArray()).toEqual({
				id: 1,
				title: 'first',
				subject_type: null,
				subject_id: null,
			});
		});
	});

	test('a creating or updating observer can veto the write', async () => {
		const events: string[] = [];

		await fixture(
			async (db, Posts) => {
				const created = Posts.newRecord({ title: 'vetoed' });

				expect(await created.save()).toBe(created);
				expect(created.$exists).toBe(false);

				const existing = await findPost(Posts, 1);

				existing.set('title', 'renamed');
				expect(await existing.save()).toBe(existing);

				expect(
					await db.execute<{ title: string }>({
						text: 'SELECT title FROM posts ORDER BY id',
						params: [],
					}),
				).toEqual([{ title: 'first' }, { title: 'second' }, { title: 'third' }]);
				expect(events).toEqual(['creating', 'updating']);
			},
			{
				creating: () => {
					events.push('creating');

					return false;
				},
				updating: () => {
					events.push('updating');

					return false;
				},
			},
		);
	});

	test('attributes that cannot be snapshotted reject the write instead of throwing', async () => {
		await fixture(async (_db, Posts) => {
			const post = await findPost(Posts, 1);

			post.mergeAttributes({ title: (() => 'callback') as unknown as string });
			const saving = post.save();

			expect(saving).toBeInstanceOf(Promise);
			await expect(saving).rejects.toThrow();
		});
	});

	test('forceDelete removes the row permanently', async () => {
		await fixture(async (db, Posts) => {
			expect(await (await findPost(Posts, 3)).forceDelete()).toBe(true);
			expect(await db.execute({ text: 'SELECT id FROM posts WHERE id = 3', params: [] })).toEqual(
				[],
			);
		});
	});

	test('restore returns null when no trashed row matches', async () => {
		await fixture(async (db) => {
			const Shelves = db.model(ShelfDefinition);

			const missing = Shelves.hydrate({ id: 99, label: 'ghost', deleted_at: '2026-01-01' });

			expect(await missing.restore()).toBeNull();
		});
	});
});

describe('static query facades', () => {
	test('withTrashed and onlyTrashed widen and invert the soft-delete scope', async () => {
		await fixture(async (db) => {
			const Shelves = db.model(ShelfDefinition);

			expect((await Shelves.query().get()).map((shelf) => shelf.id)).toEqual([1]);
			expect(
				(await Shelves.withTrashed().orderBy({ id: 'asc' }).get()).map((shelf) => shelf.id),
			).toEqual([1, 2]);
			expect((await Shelves.onlyTrashed().get()).map((shelf) => shelf.id)).toEqual([2]);
		});
	});

	test('all and firstWhere honour ordering and limits', async () => {
		await fixture(async (_db, Posts) => {
			expect(
				(await Posts.all({ orderBy: { id: 'desc' }, limit: 2 })).map((post) => post.id),
			).toEqual([3, 2]);
			expect(
				(await Posts.firstWhere({ subject_type: null }, { orderBy: { id: 'desc' } }))?.id,
			).toBe(3);
		});
	});

	test('firstOrNew returns the existing row and updateOrCreate creates a missing one', async () => {
		await fixture(async (_db, Posts) => {
			const existing = await Posts.firstOrNew({ title: 'second' });

			expect(existing.$exists).toBe(true);
			expect(existing.id).toBe(2);

			const created = await Posts.updateOrCreate({ title: 'fourth' }, {});

			expect(created.$exists).toBe(true);
			expect((await Posts.find(created.id))?.get('title')).toBe('fourth');
		});
	});

	test('terminal plans with accessors and uncloneable dehydration input reject', async () => {
		await fixture(async (_db, Posts) => {
			const options = Object.defineProperty({}, 'limit', { get: () => 1, enumerable: true });

			const all = Posts.all(options);

			expect(all).toBeInstanceOf(Promise);
			await expect(all).rejects.toThrow('Query plans cannot contain accessors.');

			const dehydrated = (
				Posts as unknown as { dehydrateAttributes(values: object): Promise<object> }
			).dehydrateAttributes({ title: () => 'callback' });

			expect(dehydrated).toBeInstanceOf(Promise);
			await expect(dehydrated).rejects.toThrow();
		});
	});

	test('terminals and dehydration reject once the binding scope has ended', async () => {
		let escaped: Posts | undefined;

		await fixture(async (_db, Posts) => {
			escaped = Posts;
		});

		if (!escaped) {
			throw new Error('Fixture did not expose its model.');
		}

		const Posts = escaped;

		const all = Posts.all();

		expect(all).toBeInstanceOf(Promise);
		await expect(all).rejects.toThrow();

		const dehydrated = (
			Posts as unknown as { dehydrateAttributes(values: object): Promise<object> }
		).dehydrateAttributes({ title: 'late' });

		expect(dehydrated).toBeInstanceOf(Promise);
		await expect(dehydrated).rejects.toThrow();
	});
});

describe('prepared constructor guard', () => {
	test('a facade over a plain repository binding refuses to construct or bind entities', async () => {
		await fixture(async (db) => {
			const binding = getRepositoryBinding(db.repository(posts));

			const facade = createBoundModel(binding as never) as unknown as {
				readonly name: string;
				hydrate(values: object): unknown;
				bind(source: unknown): unknown;
			};

			expect(() => facade.name).toThrow('A model requires a registered definition.');
			expect(() => facade.hydrate({ id: 1, title: 'x' })).toThrow(
				'A model requires a prepared constructor.',
			);

			const source = new PostEntity(
				{
					attributes: { id: 1, title: 'x', subject_type: null, subject_id: null },
					original: {},
					exists: true,
					hidden: [],
					visible: undefined,
					appends: [],
				},
				binding as never,
			);

			expect(() => facade.bind(source)).toThrow('A model requires a prepared constructor.');
		});
	});
});

describe('createModel metadata validation', () => {
	test('rejects non-plain metadata and unknown or accessor fields', () => {
		const options = { name: 'Thing', table: postTable, attributes: {} };

		expect(() => createModel(Object.assign(Object.create({}), options))).toThrow(
			'Metadata must be a plain record.',
		);
		expect(() => createModel({ ...options, extra: true } as never)).toThrow(
			'Invalid model declaration field.',
		);
		expect(() =>
			createModel(
				Object.defineProperty({ ...options }, 'aliases', { get: () => [], enumerable: true }),
			),
		).toThrow('Invalid model declaration field.');
	});
});
