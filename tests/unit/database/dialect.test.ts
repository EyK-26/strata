import { describe, expect, test } from 'bun:test';

import { currentSqlDialect } from '@getstrata/core/database/dialect';
import { op } from '@getstrata/core/database/model';
import { buildInsertQuery, buildSelectQuery } from '@getstrata/core/database/query';
import { postgresDialect } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';

type Seat = { id: number; name: string };

const seatTable = defineTable<Seat, 'id'>({
	name: 'seats',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

describe('SQL dialect', () => {
	test('PostgreSQL uses numbered placeholders, double quotes, and ILIKE', () => {
		const dialect = currentSqlDialect();

		expect(dialect).toBe(postgresDialect);
		expect(Object.isFrozen(dialect)).toBe(true);
		expect(dialect.placeholder(1)).toBe('$1');
		expect(dialect.quoteIdentifier('users')).toBe('"users"');
		expect(dialect.ilikeOperator()).toBe('ILIKE');
		expect(dialect.nowExpression()).toBe('NOW()');
		expect(dialect.returningClause('id')).toBe(' RETURNING id');
		expect(dialect.nullsLastSuffix()).toBe(' NULLS LAST');
		expect(dialect.castToText('$1')).toBe('$1::text');

		const insert = buildInsertQuery(currentSqlDialect(), seatTable, { name: 'Backend' });

		expect(insert.text).toContain('INSERT INTO "seats"');
		expect(insert.text).toContain('$1');
		expect(insert.text).toContain('RETURNING');
	});

	test('rejects unsafe identifiers', () => {
		expect(() => currentSqlDialect().quoteIdentifier('users;drop')).toThrow(
			'Invalid SQL identifier',
		);
	});

	test('full-text search compiles to a PostgreSQL text-search predicate', () => {
		const built = buildSelectQuery(currentSqlDialect(), seatTable, {
			where: { name: op({ tsMatch: 'backend' }) } as never,
		});

		expect(built.text).toContain("@@ plainto_tsquery('english', $1)");
		expect(built.params).toEqual(['backend']);
	});
});
