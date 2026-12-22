import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { op } from '@getstrata/core/database/model';
import {
	buildInsertQuery,
	buildLimitedRelationQuery,
	buildQueryWhereClause,
	buildSelectQuery,
	quoteIdentifier,
} from '@getstrata/core/database/query';
import {
	buildHasManyThroughQuery,
	buildPivotLookupQuery,
} from '@getstrata/core/database/relationQueries';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';
import type { QueryOptions } from '@getstrata/core/database/types';

type Widget = { id: number; label: string; owner_id: number };

const widgets = defineTable<Widget, 'id'>({
	name: 'widgets',
	primaryKey: 'id',
	columns: ['id', 'label', 'owner_id'],
});

test('explicit PostgreSQL descriptor determines exact SQL without ambient context', () => {
	const options: QueryOptions<Widget> = {
		select: [
			{ kind: 'literalText', value: 'marker', as: 'kind' },
			{ kind: 'column', table: 'widgets', column: 'id' },
		],
		where: { label: op({ ilike: 'a%' }) },
		orderBy: { column: 'label', direction: 'ASC', nulls: 'last' },
		limit: 2,
	};

	const dialect = postgresDialect;

	assert.deepEqual(
		buildSelectQuery(dialect, widgets, options),
		{
			text: 'SELECT $1::text AS "kind", "widgets"."id" FROM "widgets" WHERE "widgets"."label" ILIKE $2 ORDER BY "widgets"."label" ASC NULLS LAST LIMIT 2',
			params: ['marker', 'a%'],
		},
		'The descriptor determines the SELECT and ordered parameters',
	);
	assert.deepEqual(
		buildInsertQuery(dialect, widgets, { label: 'alpha', owner_id: 4 }),
		{
			text: 'INSERT INTO "widgets" ("label", "owner_id") VALUES ($1, $2) RETURNING "widgets"."id", "widgets"."label", "widgets"."owner_id"',
			params: ['alpha', 4],
		},
		'The descriptor determines INSERT quoting, placeholders and RETURNING',
	);
});

test('limited, through and pivot queries preserve nested parameters', () => {
	const pg = postgresDialect;

	const options: QueryOptions<Widget> = {
		select: [
			{ kind: 'literalText', value: 'entry', as: 'kind' },
			{ kind: 'column', table: 'widgets', column: 'id' },
		],
		where: { owner_id: op({ in: [7, 8] }) },
		whereNodes: [
			{
				kind: 'and',
				group: [
					{ kind: 'and', where: { label: op({ ilike: '%needle%' }) } },
					{ kind: 'or', where: { id: op({ gt: 10 }) } },
				],
			},
		],
		orderBy: { column: 'id', direction: 'ASC' },
		limit: 2,
		offset: 1,
	};

	let sourceCalls = 0;

	const limited = buildLimitedRelationQuery(
		pg,
		widgets,
		options,
		{ table: 'widgets', column: 'owner_id' },
		(columns, rank, params) => {
			sourceCalls++;

			const where = buildQueryWhereClause(pg, widgets, options, options.whereNodes, params);

			return `SELECT ${columns}, ${rank} FROM ${quoteIdentifier(pg, 'widgets')}${where.clause}`;
		},
	);

	assert.equal(sourceCalls, 1);
	assert.deepEqual(
		limited,
		{
			text: 'SELECT * FROM (SELECT $1::text AS "kind", "widgets"."id", ROW_NUMBER() OVER (PARTITION BY "widgets"."owner_id" ORDER BY "widgets"."id" ASC) AS "__strata_eager_row_number" FROM "widgets" WHERE "widgets"."owner_id" IN ($2, $3) AND ("widgets"."label" ILIKE $4 OR "widgets"."id" > $5)) AS "__strata_eager" WHERE "__strata_eager_row_number" > 1 AND "__strata_eager_row_number" <= 3 ORDER BY "__strata_eager_row_number"',
			params: ['entry', 7, 8, '%needle%', 10],
		},
		'The outer query and nested WHERE use the supplied PostgreSQL descriptor',
	);
	assert.deepEqual(
		buildHasManyThroughQuery(
			pg,
			widgets,
			{
				throughTable: 'owners',
				firstKey: 'group_id',
				secondLocalKey: 'id',
				secondKey: 'owner_id',
			},
			[31, 32],
			{
				where: { label: 'ready' },
				whereNodes: [
					{
						kind: 'and',
						group: [
							{ kind: 'and', where: { owner_id: op({ gt: 0 }) } },
							{ kind: 'or', where: { id: op({ gt: 9 }) } },
						],
					},
				],
				orderBy: { column: 'id', direction: 'ASC' },
				limit: 2,
				offset: 1,
			},
		),
		{
			text: 'SELECT * FROM (SELECT "widgets"."id", "widgets"."label", "widgets"."owner_id", "owners"."group_id" AS "__through_parent_id", ROW_NUMBER() OVER (PARTITION BY "owners"."group_id" ORDER BY "widgets"."id" ASC) AS "__strata_eager_row_number" FROM "widgets" INNER JOIN "owners" ON "owners"."id" = "widgets"."owner_id" WHERE "owners"."group_id" IN ($1, $2) AND ("widgets"."label" = $3 AND ("widgets"."owner_id" > $4 OR "widgets"."id" > $5))) AS "__strata_eager" WHERE "__strata_eager_row_number" > 1 AND "__strata_eager_row_number" <= 3 ORDER BY "__strata_eager_row_number"',
			params: [31, 32, 'ready', 0, 9],
		},
		'The through callback accumulates parent and filter values in order',
	);
	assert.deepEqual(
		buildPivotLookupQuery(
			pg,
			{ pivotTable: 'group_widget', foreignPivotKey: 'group_id' },
			[31, 32],
		),
		{ text: 'SELECT * FROM "group_widget" WHERE "group_id" IN ($1, $2)', params: [31, 32] },
	);
});

test('the limited-relation compiler rejects unsafe windows before calling the SQL source', () => {
	function compile(options: QueryOptions<Widget>) {
		return buildLimitedRelationQuery(
			postgresDialect,
			widgets,
			{ limit: 1, ...options },
			{ table: 'widgets', column: 'owner_id' },
			() => assert.fail('an invalid window must never reach the SQL source'),
		);
	}

	for (const options of [
		{ lock: { mode: 'update' as const } },
		{ groupBy: ['owner_id'] },
		{ having: { id: 1 } },
	]) {
		assert.throws(
			() => compile(options),
			/Limited eager relations do not support row locks, grouping or HAVING/,
		);
	}

	assert.throws(
		() =>
			compile({
				select: [
					{ kind: 'column', table: 'widgets', column: 'id', as: '__strata_eager_row_number' },
				],
			}),
		/Reserved eager relation column: __strata_eager_row_number/,
	);
});
