import { describe, expect, test } from 'bun:test';

import { type BoundModel, defineModel } from '@getstrata/core/database/definitions';
import { RecordNotFoundError } from '@getstrata/core/database/errors';
import { filterMassAssignable, hydrateValue, Model } from '@getstrata/core/database/model';
import { belongsTo, hasMany } from '@getstrata/core/database/relationships';
import { defineTable } from '@getstrata/core/database/table';
import type { TableQuery } from '@getstrata/core/database/tableQuery';

import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

interface Article {
	id: number;
	title: string;
	body: string;
	meta: Record<string, unknown> | null;
	published: boolean;
	created_at: Date;
	updated_at: Date;
}

interface Comment {
	id: number;
	article_id: number;
	body: string;
}

const articleTable = defineTable<Article, 'id'>({
	name: 'articles',
	primaryKey: 'id',
	columns: ['id', 'title', 'body', 'meta', 'published', 'created_at', 'updated_at'],
});

const commentTable = defineTable<Comment, 'id'>({
	name: 'comments',
	primaryKey: 'id',
	columns: ['id', 'article_id', 'body'],
});

class FakeConnection {
	readonly calls: Array<{ query: string; params: readonly unknown[] }> = [];
	private readonly responses: unknown[][] = [];

	queue(rows: unknown[]): void {
		this.responses.push(rows);
	}

	async unsafe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
		this.calls.push({ query, params: [...params] });

		return (this.responses.shift() ?? []) as T[];
	}
}

class ArticleModelBase extends Model<Article, 'id'> {}

class CommentModelEntity extends Model<Comment, 'id'> {}

const attributes = {
	fillable: ['title', 'body', 'meta', 'published'] as const,
	casts: {
		meta: 'json-text',
		published: 'bool',
		created_at: 'datetime',
		updated_at: 'datetime',
	} as const,
};

const articles = articleTable;

const comments = commentTable;

const ArticleDefinition = defineModel({
	name: 'Article',
	table: articles,
	dependencies: [],
	attributes,
	construct: (state, binding) => new ArticleModelBase(state, binding),
});

const ScopedDefinition = defineModel({
	name: 'ScopedArticle',
	table: articles,
	dependencies: [],
	attributes,
	scopes: [(query) => query.where({ published: true })],
	construct: (state, binding) => new ArticleModelBase(state, binding),
});

const CommentDefinition = defineModel({
	name: 'Comment',
	table: comments,
	dependencies: [],
	attributes: {},
	construct: (state, binding) => new CommentModelEntity(state, binding),
});

async function withArticles(
	connection: FakeConnection,
	work: (context: {
		ModelClass: BoundModel<Article, 'id', ArticleModelBase>;
		ScopedModelClass: BoundModel<Article, 'id', ArticleModelBase>;
		CommentModel: BoundModel<Comment, 'id', CommentModelEntity>;
		articleQuery: TableQuery<Article, 'id'>;
		commentQuery: TableQuery<Comment, 'id'>;
	}) => Promise<void>,
) {
	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },

				models: [ArticleDefinition, ScopedDefinition, CommentDefinition],
			},
			connection,
		},
		async (db) =>
			work({
				ModelClass: db.model(ArticleDefinition),
				ScopedModelClass: db.model(ScopedDefinition),
				CommentModel: db.model(CommentDefinition),
				articleQuery: db.table(articles),
				commentQuery: db.table(comments),
			}),
	);
}

describe('Model mass assignment', () => {
	test('fillable restricts assignable keys', () => {
		const filtered = filterMassAssignable(attributes.fillable, undefined, {
			id: 99,
			title: 'Hello',
			body: 'World',
			created_at: new Date(),
		});

		expect(filtered).toEqual({
			title: 'Hello',
			body: 'World',
		});
	});

	test('guarded blocks all keys when set to true', () => {
		expect(filterMassAssignable(undefined, true, { title: 'Blocked' })).toEqual({});
	});
});

describe('Model casts', () => {
	test('hydrates json and bool values', () => {
		expect(hydrateValue('{"a":1}', 'json-text')).toEqual({ a: 1 });
		expect(hydrateValue('true', 'bool')).toBe(true);
		expect(hydrateValue('2026-01-01T00:00:00.000Z', 'datetime')).toEqual(
			new Date('2026-01-01T00:00:00.000Z'),
		);
	});
});

describe('Model persistence', () => {
	test('create inserts with timestamps and casts', async () => {
		const connection = new FakeConnection();

		await withArticles(connection, async ({ ModelClass }) => {
			connection.queue([
				{
					id: 1,
					title: 'Draft',
					body: 'Content',
					meta: '{"tags":["a"]}',
					published: true,
					created_at: new Date('2026-01-01T00:00:00.000Z'),
					updated_at: new Date('2026-01-01T00:00:00.000Z'),
				},
			]);

			const article = (await ModelClass.create({
				title: 'Draft',
				body: 'Content',
				meta: { tags: ['a'] },
				published: true,
			})) as unknown as Model<Article, 'id'>;

			expect(article.id).toBe(1);
			expect(article.get('meta')).toEqual({ tags: ['a'] });
			expect(article.get('published')).toBe(true);
			expect(connection.calls[0]?.query).toContain('INSERT');
		});
	});

	test('save updates an existing record', async () => {
		const connection = new FakeConnection();

		await withArticles(connection, async ({ ModelClass }) => {
			const article = ModelClass.hydrate({
				id: 1,
				title: 'Before',
				body: 'Old',
				meta: null,
				published: false,
				created_at: new Date('2026-01-01T00:00:00.000Z'),
				updated_at: new Date('2026-01-01T00:00:00.000Z'),
			});

			connection.queue([
				{
					id: 1,
					title: 'After',
					body: 'Old',
					meta: null,
					published: false,
					created_at: new Date('2026-01-01T00:00:00.000Z'),
					updated_at: new Date('2026-01-02T00:00:00.000Z'),
				},
			]);

			article.mergeAttributes({ title: 'After' });
			await article.save();

			expect(article.get('title')).toBe('After');
			expect(connection.calls[0]?.query).toContain('UPDATE');
		});
	});

	test('update merges assignable changes and persists', async () => {
		const connection = new FakeConnection();

		await withArticles(connection, async ({ ModelClass }) => {
			const article = ModelClass.hydrate({
				id: 2,
				title: 'Keep',
				body: 'Old',
				meta: null,
				published: false,
				created_at: new Date(),
				updated_at: new Date(),
			});

			connection.queue([
				{
					id: 2,
					title: 'Keep',
					body: 'New body',
					meta: null,
					published: true,
					created_at: new Date(),
					updated_at: new Date(),
				},
			]);

			await article.update({ body: 'New body', published: true });

			expect(article.get('body')).toBe('New body');
			expect(article.get('published')).toBe(true);
		});
	});

	test('delete removes a record', async () => {
		const connection = new FakeConnection();

		await withArticles(connection, async ({ ModelClass }) => {
			const article = ModelClass.hydrate({
				id: 3,
				title: 'Delete me',
				body: '',
				meta: null,
				published: false,
				created_at: new Date(),
				updated_at: new Date(),
			});

			connection.queue([]);
			expect(await article.delete()).toBeFalse();
			expect(article.$exists).toBeTrue();
			connection.queue([{ deleted_id: 3 }]);

			expect(await article.delete()).toBe(true);
			expect(article.$exists).toBeFalse();
			expect(connection.calls[0]?.query).toContain('DELETE');
		});
	});
});

describe('Model queries', () => {
	test('findOrFail throws RecordNotFoundError by default', async () => {
		const connection = new FakeConnection();

		connection.queue([]);
		await expect(
			withArticles(connection, async ({ ModelClass }) => {
				await ModelClass.findOrFail(404);
			}),
		).rejects.toThrow(RecordNotFoundError);
	});

	test('global scopes apply to query()', async () => {
		const connection = new FakeConnection();

		await withArticles(connection, async ({ ScopedModelClass }) => {
			connection.queue([
				{
					id: 1,
					title: 'Live',
					body: '',
					meta: null,
					published: true,
					created_at: new Date(),
					updated_at: new Date(),
				},
			]);

			const rows = await ScopedModelClass.query().get();

			expect(rows).toHaveLength(1);
			expect(connection.calls[0]?.query).toContain('"published"');
		});
	});
});

describe('Model relationships', () => {
	test('loadHasMany attaches related records', async () => {
		const connection = new FakeConnection();

		await withArticles(connection, async ({ ModelClass, commentQuery }) => {
			const article = ModelClass.hydrate({
				id: 1,
				title: 'Parent',
				body: '',
				meta: null,
				published: true,
				created_at: new Date(),
				updated_at: new Date(),
			});

			const relation = hasMany<Article, Comment, 'id', 'article_id'>({
				name: 'comments',
				localKey: 'id',
				foreignKey: 'article_id',
			});

			for (const alias of ['save', 'constructor', '__proto__', 'id']) {
				await expect(article.loadHasMany(alias, relation, commentQuery)).rejects.toThrow(
					'relation alias',
				);
			}

			expect(connection.calls).toEqual([]);
			connection.queue([{ id: 10, article_id: 1, body: 'Nice post' }]);

			const loaded = await article.loadHasMany(
				'comments',
				relation,
				commentQuery.where({ body: 'Nice post' }),
			);

			expect(connection.calls[0]?.params).toContain('Nice post');

			expect(loaded.comments).toEqual([{ id: 10, article_id: 1, body: 'Nice post' }]);
		});
	});

	test('loadBelongsTo attaches the parent record', async () => {
		const connection = new FakeConnection();

		await withArticles(connection, async ({ CommentModel, articleQuery }) => {
			const comment = CommentModel.hydrate({ id: 10, article_id: 1, body: 'Reply' });

			const relation = belongsTo<Comment, Article, 'article_id', 'id'>({
				name: 'article',
				foreignKey: 'article_id',
				ownerKey: 'id',
			});

			connection.queue([
				{
					id: 1,
					title: 'Parent',
					body: '',
					meta: null,
					published: true,
					created_at: new Date(),
					updated_at: new Date(),
				},
			]);

			const loaded = await comment.loadBelongsTo('article', relation, articleQuery);

			expect(loaded.article?.title).toBe('Parent');
		});
	});
});

test('touch and fresh preserve scopes, reject pending edits and only timestamp a persisted row', async () => {
	const connection = new FakeConnection();

	await withArticles(connection, async ({ ScopedModelClass }) => {
		const row = {
			id: 1,
			title: 'persisted',
			body: 'body',
			meta: null,
			published: true,
			created_at: new Date(0),
			updated_at: new Date(0),
		};

		const pending = ScopedModelClass.newRecord({ title: 'new' });

		await expect(pending.touch()).rejects.toThrow('persisted');
		const article = ScopedModelClass.hydrate(row);

		article.set('title', 'unsaved');
		await expect(article.touch()).rejects.toThrow('pending');
		expect(connection.calls).toHaveLength(0);
		article.set('title', 'persisted');
		connection.queue([{ ...row, updated_at: new Date(1) }]);
		expect(await article.touch()).toBe(article);
		expect(article.wasChanged('updated_at')).toBeTrue();
		expect(article.get('updated_at').getTime()).toBe(1);
		expect(connection.calls[0]?.query).toContain(
			'SET "updated_at" = $1 WHERE "id" = $2 AND ("articles"."published" = $3)',
		);
		expect(connection.calls[0]?.params).toEqual([expect.any(Date), 1, true]);
		connection.queue([]);
		expect(await article.fresh()).toBeNull();
		expect(connection.calls[1]?.query).toContain('"published" =');
	});
});

test('unobserved root updates keep pending JSON independent and skip SQL on a clean save', async () => {
	const connection = new FakeConnection();

	await withArticles(connection, async ({ ModelClass }) => {
		const row = {
			id: 1,
			title: 'persisted',
			body: 'body',
			meta: null,
			published: true,
			created_at: new Date(0),
			updated_at: new Date(0),
		};

		const article = ModelClass.hydrate(row);

		const replacement = { tags: ['b'] };

		connection.queue([{ ...row, meta: JSON.stringify(replacement), updated_at: new Date(1) }]);
		const saving = article.update({ meta: replacement });

		replacement.tags.push('late');
		await saving;
		expect(connection.calls[0]?.params).toContain('{"tags":["b"]}');
		expect(article.get('meta')).toEqual({ tags: ['b'] });
		expect(article.isDirty()).toBeFalse();
		expect(article.wasChanged('meta')).toBeTrue();
		expect(article.wasChanged('updated_at')).toBeTrue();
		await article.save();
		expect(connection.calls).toHaveLength(1);
		const meta = article.get('meta');

		if (meta) {
			meta.extra = 'pending';
		}

		expect(article.isDirty('meta')).toBeTrue();
	});
});
