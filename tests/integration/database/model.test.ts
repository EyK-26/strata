import { describe, expect, test } from 'bun:test';

import { RecordNotFoundError } from '#core/database/errors';
import {
	defineModel,
	field,
	filterMassAssignable,
	hydrateValue,
	type Model,
} from '#core/database/model';
import { belongsTo, hasMany } from '#core/database/relationships';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';
import type { TableQuery } from '#core/database/tableQuery';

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

const articleFields = {
	id: field.number(),
	title: field.string(),
	body: field.string(),
	meta: field.nullable(field.json<Record<string, unknown>>()),
	published: field.boolean(),
	created_at: field.timestamp(),
	updated_at: field.timestamp(),
};

class ArticleEntity extends defineModel({
	table: 'articles',
	fields: articleFields,
	name: 'Article',
}) {
	static $fillable = ['title', 'body', 'meta', 'published'];
	static $casts = { meta: 'json-text' as const, published: 'bool' as const };
}

class ArchivableArticle extends defineModel({
	table: 'articles',
	fields: { ...articleFields, deleted_at: field.nullable(field.timestamp()) },
	softDeletes: true,
	name: 'ArchivableArticle',
}) {
	static $fillable = ['title'];
	static $casts = { meta: 'json-text' as const, published: 'bool' as const };
}

class CommentModelEntity extends defineModel({
	table: 'comments',
	fields: { id: field.number(), article_id: field.number(), body: field.string() },
}) {}

const articles = articleTable;

const comments = commentTable;

function bound(db: DatabaseSession) {
	return {
		ModelClass: db.model(ArticleEntity),
		ArchivableModelClass: db.model(ArchivableArticle),
		CommentModel: db.model(CommentModelEntity),
	};
}

async function withArticles(
	connection: FakeConnection,
	work: (context: {
		ModelClass: ReturnType<typeof bound>['ModelClass'];
		ArchivableModelClass: ReturnType<typeof bound>['ArchivableModelClass'];
		CommentModel: ReturnType<typeof bound>['CommentModel'];
		articleQuery: TableQuery<Article, 'id'>;
		commentQuery: TableQuery<Comment, 'id'>;
	}) => Promise<void>,
) {
	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },

				models: [ArticleEntity, ArchivableArticle, CommentModelEntity],
			},
			connection,
		},
		async (db) =>
			work({
				...bound(db),
				articleQuery: db.table(articles),
				commentQuery: db.table(comments),
			}),
	);
}

describe('Model mass assignment', () => {
	test('fillable restricts assignable keys', () => {
		const filtered = filterMassAssignable(['title', 'body', 'meta', 'published'], undefined, {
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

test('touch and fresh keep the soft-delete filter, reject pending edits and only timestamp a persisted row', async () => {
	const connection = new FakeConnection();

	await withArticles(connection, async ({ ArchivableModelClass }) => {
		const row = {
			id: 1,
			title: 'persisted',
			body: 'body',
			meta: null,
			published: true,
			created_at: new Date(0),
			updated_at: new Date(0),
			deleted_at: null,
		};

		const pending = ArchivableModelClass.newRecord({ title: 'new' });

		await expect(pending.touch()).rejects.toThrow('persisted');
		const article = ArchivableModelClass.hydrate(row);

		article.set('title', 'unsaved');
		await expect(article.touch()).rejects.toThrow('pending');
		expect(connection.calls).toHaveLength(0);
		article.set('title', 'persisted');
		connection.queue([{ ...row, updated_at: new Date(1) }]);
		expect(await article.touch()).toBe(article);
		expect(article.wasChanged('updated_at')).toBeTrue();
		expect(article.get('updated_at').getTime()).toBe(1);
		expect(connection.calls[0]?.query).toContain(
			'SET "updated_at" = $1 WHERE "id" = $2 AND ("articles"."deleted_at" IS NULL)',
		);
		expect(connection.calls[0]?.params).toEqual([expect.any(Date), 1]);
		connection.queue([]);
		expect(await article.fresh()).toBeNull();
		expect(connection.calls[1]?.query).toContain('"deleted_at" IS NULL');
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
