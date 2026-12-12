import { expect, test } from 'bun:test';

import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { defineModel, defineRepository } from '@getstrata/core/database/definitions';
import { dialectFor } from '@getstrata/core/database/dialect';
import { Model } from '@getstrata/core/database/model';
import { buildSelectQuery } from '@getstrata/core/database/query';
import { Schema } from '@getstrata/core/database/schema';
import { defineTable } from '@getstrata/core/database/table';
import { WhereBuilder } from '@getstrata/core/database/whereBuilder';

import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';
import {
	createNativePersistenceApplication,
	sessionSql,
} from '../helpers/nativePersistenceApplication';

type Row = { id: number; title: string | null; body: string | null };

const table = defineTable<Row, 'id'>({
	name: 'documents',
	primaryKey: 'id',
	columns: ['id', 'title', 'body'],
	defaultOrderBy: { column: 'id', direction: 'ASC' },
});

const documents = defineRepository({
	name: 'FullTextDocuments',
	table,
	dependencies: [],
	create: (binding) => new BaseRepository(binding),
});

class Document extends Model<Row, 'id'> {}

const documentModel = defineModel({
	name: 'FullTextDocument',
	repository: documents,
	dependencies: [],
	attributes: { guarded: [] },
	construct: (state, binding) => new Document(state, binding),
});

test('native fullText indexes match nullable text queries, language and cursor semantics', () =>
	withIsolatedPostgres(async (database) => {
		const owner = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(database) },
			repositories: [documents],
			models: [documentModel],
		});

		try {
			await owner.run(async (selected) => {
				await Schema.run(sessionSql(selected), 'pgsql', (schema) => {
					schema.create('documents', (columns) => {
						columns.id();
						columns.text('title').nullable();
						columns.text('body').nullable();
						columns.fullText('body');
						columns.fullText(['title', 'body'], { name: 'documents_english' });
					});
				});
				for (const [title, body] of [
					['Running', null],
					[null, 'run catalog'],
					['cat', 'dog'],
					['catdog', null],
					[null, null],
					['the', null],
					[null, 'running'],
				] as const) {
					await selected.repository(documents).create({ title, body });
				}

				await Schema.run(sessionSql(selected), 'pgsql', (schema) => {
					schema.table('documents', (columns) =>
						columns.fullText(['title', 'body'], {
							name: 'documents_simple',
							config: 'pg_catalog.simple',
							concurrently: true,
						}),
					);
				});
				await Schema.run(sessionSql(selected), 'pgsql', (schema) => {
					schema.table('documents', (columns) =>
						columns.fullText(['title', 'body'], 'documents_english'),
					);
				});
				const repository = selected.repository(documents);

				const ids = (rows: Row[]) => rows.map((row) => row.id);

				expect(ids(await repository.query().whereFullText(['title', 'body'], 'run').get())).toEqual(
					[1, 2, 7],
				);
				expect(ids(await repository.query().whereFullText('body', 'run').get())).toEqual([2, 7]);
				expect(
					ids(await repository.query().whereFullText(['title', 'body'], 'cat dog').get()),
				).toEqual([3]);
				expect(
					ids(await repository.query().whereFullText(['title', 'body'], 'catdog').get()),
				).toEqual([4]);
				expect(await repository.query().whereFullText(['title', 'body'], '').get()).toEqual([]);
				expect(await repository.query().whereFullText(['title', 'body'], 'the').get()).toEqual([]);
				const simple = () =>
					repository
						.query()
						.whereFullText(['title', 'body'], 'running', { config: 'pg_catalog.simple' });

				const first = await simple().cursorPaginate({ perPage: 1 });

				expect(ids(first.data)).toEqual([1]);
				expect(first.meta.next_cursor).toBe(1);
				const second = await simple().cursorPaginate({
					perPage: 1,
					cursor: first.meta.next_cursor ?? undefined,
				});

				expect(ids(second.data)).toEqual([7]);
				expect(second.meta.has_more).toBe(false);
				expect(
					ids(
						await repository
							.query()
							.where({ id: 5 })
							.orWhereFullText(['title', 'body'], 'running', { config: 'simple' })
							.get(),
					),
				).toEqual([1, 5, 7]);
				expect(
					ids(
						await repository
							.query()
							.where((where) =>
								where.whereFullText('title', 'cat').orWhereFullText('body', 'catalog'),
							)
							.get(),
					),
				).toEqual([2, 3]);
				const models = await selected
					.model(documentModel)
					.query()
					.whereFullText('title', 'cat')
					.orWhereFullText('body', 'catalog')
					.get();

				expect(models.map((model) => model.id)).toEqual([2, 3]);

				await selected.transaction(async (transaction) => {
					await transaction.execute({ text: 'SET LOCAL enable_seqscan = off', params: [] });
					const where = new WhereBuilder<Row>().whereFullText(['title', 'body'], 'running');

					const query = buildSelectQuery(dialectFor('pgsql'), table, { orderBy: [] }, where.nodes);

					const plan = await transaction.execute({
						text: `EXPLAIN (FORMAT JSON) ${query.text}`,
						params: query.params,
					});

					expect(JSON.stringify(plan)).toContain('documents_english');
				});
				await Schema.run(sessionSql(selected), 'pgsql', (schema) => {
					schema.table('documents', (columns) => columns.dropIndex('documents_simple'));
				});
				const indexes = await selected.execute<{ name: string }>({
					text: "SELECT indexname AS name FROM pg_indexes WHERE tablename = 'documents'",
					params: [],
				});

				expect(indexes.map((index) => index.name)).not.toContain('documents_simple');
				expect((await repository.findAll()).length).toBe(7);
			});
		} finally {
			await owner.close();
		}
	}, 'schema_fulltext'));

test('stored-vector matching and rank use the explicitly selected PostgreSQL configuration', () =>
	withIsolatedPostgres(async (database) => {
		const owner = await createNativePersistenceApplication({
			default: 'main',
			connections: { main: isolatedConnection(database) },
		});

		try {
			await owner.run(async (selected) => {
				await selected.execute({
					text: 'CREATE TABLE stored_search(id INTEGER, vector TSVECTOR)',
					params: [],
				});
				await selected.execute({
					text: "INSERT INTO stored_search VALUES (1,to_tsvector('simple','the running'))",
					params: [],
				});
				const stored = defineTable<{ id: number; vector: string }, 'id'>({
					name: 'stored_search',
					primaryKey: 'id',
					columns: ['id', 'vector'],
				});

				const query = buildSelectQuery(dialectFor('pgsql'), stored, {
					select: [
						{
							kind: 'tsRank',
							table: 'stored_search',
							column: 'vector',
							query: 'the',
							config: 'simple',
							as: 'rank',
						},
					],
					where: { vector: { tsMatch: { query: 'the', config: 'simple' } } },
				});

				const [ranked] = await selected.execute<{ rank: number }>(query);

				expect(ranked?.rank).toBeGreaterThan(0);
				expect(
					await selected.execute(
						buildSelectQuery(dialectFor('pgsql'), stored, {
							where: { vector: { tsMatch: 'the' } },
						}),
					),
				).toEqual([]);
			});
		} finally {
			await owner.close();
		}
	}, 'query_fulltext'));
