import { expect, test } from 'bun:test';

import { dialectFor } from '@getstrata/core/database/dialect';
import { buildAdvancedWhereClause, buildSelectQuery } from '@getstrata/core/database/query';
import { Blueprint, compileBlueprint } from '@getstrata/core/database/schema';
import { defineTable } from '@getstrata/core/database/table';
import { WhereBuilder } from '@getstrata/core/database/whereBuilder';

type Row = { id: number; title: string; body: string | null };

const table = defineTable<Row, 'id'>({
	name: 'documents',
	primaryKey: 'id',
	columns: ['id', 'title', 'body'],
});

test('fullText snapshots columns and compiles matching native GIN expressions', () => {
	const columns = ['title', 'body'];

	const options = { name: 'documents_search', config: 'simple' };

	const blueprint = new Blueprint('documents', 'alter');

	blueprint.fullText(columns, options);
	columns.push('later');
	options.config = 'english';
	expect(compileBlueprint('pgsql', blueprint)).toEqual([
		`CREATE INDEX IF NOT EXISTS "documents_search" ON "documents" USING GIN(to_tsvector('simple', coalesce("title", '') || ' ' || coalesce("body", '')))`,
	]);
	const where = new WhereBuilder<Row>().whereFullText(['title', 'body'], "' OR true --", {
		config: 'simple',
	});

	const compiled = buildAdvancedWhereClause(
		dialectFor('pgsql'),
		'documents',
		{ id: 1 },
		where.nodes,
	);

	expect(compiled.clause).toBe(
		` WHERE "documents"."id" = $1 AND to_tsvector('simple', coalesce("documents"."title", '') || ' ' || coalesce("documents"."body", '')) @@ plainto_tsquery('simple', $2)`,
	);
	expect(compiled.params).toEqual([1, "' OR true --"]);
	const concurrent = new Blueprint('documents', 'alter');

	concurrent.fullText('body', { name: 'search_concurrent', concurrently: true });
	expect(compileBlueprint('pgsql', concurrent)[0]).toStartWith('CREATE INDEX CONCURRENTLY ');
	expect(compileBlueprint('pgsql', concurrent)[0]).not.toContain('IF NOT EXISTS');
});

test('full text configuration and options fail explicitly before emitting SQL', () => {
	for (const config of ['', ' english', "english'); DROP TABLE documents;--", 'a.b.c', null, 2]) {
		expect(() =>
			new Blueprint('documents', 'alter').fullText('body', {
				config: config as never,
			}),
		).toThrow(TypeError);
		expect(() =>
			buildSelectQuery(dialectFor('pgsql'), table, {
				where: { body: { tsMatch: { query: 'running', config: config as never } } },
			}),
		).toThrow(TypeError);
		expect(() =>
			buildSelectQuery(dialectFor('pgsql'), table, {
				select: [
					{
						kind: 'tsRank',
						table: 'documents',
						column: 'body',
						query: 'running',
						config: config as never,
						as: 'rank',
					},
				],
			}),
		).toThrow(TypeError);
	}

	for (const columns of [[], ['body', 'body'], ['body || title'], ['a.b'], [1], null]) {
		expect(() => new Blueprint('documents', 'alter').fullText(columns as never)).toThrow(TypeError);
		expect(() => new WhereBuilder<Row>().whereFullText(columns as never, 'query')).toThrow(
			TypeError,
		);
	}

	for (const options of [
		null,
		[],
		{ language: 'english' },
		{ name: '' },
		{ concurrently: 'yes' },
	]) {
		expect(() => new Blueprint('documents', 'alter').fullText('body', options as never)).toThrow(
			TypeError,
		);
	}

	for (const options of [null, [], { language: 'english' }]) {
		expect(() => new WhereBuilder<Row>().whereFullText('body', 'query', options as never)).toThrow(
			TypeError,
		);
	}

	for (const match of [null, 1, [], {}, { query: 1 }, { query: 'text', mode: 'raw' }]) {
		expect(() =>
			buildSelectQuery(dialectFor('pgsql'), table, {
				where: { body: { tsMatch: match as never } },
			}),
		).toThrow(TypeError);
	}
});
