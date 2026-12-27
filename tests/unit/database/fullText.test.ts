import { expect, test } from 'bun:test';

import { op } from '#core/database/queryExpression';
import { buildSelectQuery } from '#core/database/querySelect';
import { buildAdvancedWhereClause } from '#core/database/queryWhere';
import { Blueprint } from '#core/database/schema/blueprint';
import { compileBlueprint } from '#core/database/schema/grammars/compileStatements';
import { defineTable } from '#core/database/table';
import { WhereBuilder } from '#core/database/whereBuilder';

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
	expect(compileBlueprint(blueprint)).toEqual([
		`CREATE INDEX "documents_search" ON "documents" USING GIN(to_tsvector('simple', coalesce("title", '') || ' ' || coalesce("body", '')))`,
	]);
	const where = new WhereBuilder<Row>().whereFullText(['title', 'body'], "' OR true --", {
		config: 'simple',
	});

	const compiled = buildAdvancedWhereClause('documents', { id: 1 }, where.nodes);

	expect(compiled.clause).toBe(
		` WHERE "documents"."id" = $1 AND to_tsvector('simple', coalesce("documents"."title", '') || ' ' || coalesce("documents"."body", '')) @@ plainto_tsquery('simple', $2)`,
	);
	expect(compiled.params).toEqual([1, "' OR true --"]);
	const concurrent = new Blueprint('documents', 'alter');

	concurrent.fullText('body', { name: 'search_concurrent', concurrently: true });
	concurrent.fullText('body', 'search_named');
	expect(compileBlueprint(concurrent)[0]).toStartWith('CREATE INDEX CONCURRENTLY ');
	expect(compileBlueprint(concurrent)[0]).not.toContain('IF NOT EXISTS');
	expect(compileBlueprint(concurrent)[1]).toStartWith('CREATE INDEX "search_named" ');
});

test('full text configuration and options fail explicitly before emitting SQL', () => {
	for (const config of ['', ' english', "english'); DROP TABLE documents;--", 'a.b.c', null, 2]) {
		expect(() =>
			new Blueprint('documents', 'alter').fullText('body', {
				config: config as never,
			}),
		).toThrow(TypeError);
		expect(() =>
			buildSelectQuery(table, {
				where: { body: op({ tsMatch: { query: 'running', config: config as never } }) },
			}),
		).toThrow(TypeError);
		expect(() =>
			buildSelectQuery(table, {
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
			buildSelectQuery(table, {
				where: { body: op({ tsMatch: match as never }) },
			}),
		).toThrow(TypeError);
	}
});
