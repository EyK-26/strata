import { describe, expect, test } from 'bun:test';

import { currentSqlDialect } from '@getstrata/core/database/dialect';
import { buildInsertQuery, buildSelectQuery } from '@getstrata/core/database/query';
import { assertPostgresDriver, postgresDialect } from '@getstrata/core/database/sqlDialects';
import { defineTable } from '@getstrata/core/database/table';

import { restoreEnvVar } from '../../helpers/restoreEnv';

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
		expect(dialect.driver).toBe('pgsql');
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

	test('ignores the ambient environment: PostgreSQL is the only dialect', () => {
		const previous = process.env.DB_CONNECTION;

		process.env.DB_CONNECTION = 'sqlite';
		try {
			expect(currentSqlDialect()).toBe(postgresDialect);
		} finally {
			restoreEnvVar('DB_CONNECTION', previous);
		}
	});

	test("the legacy driver literal accepts only 'pgsql'", () => {
		expect(() => assertPostgresDriver('pgsql')).not.toThrow();
		for (const [driver, named] of [
			['sqlite', '"sqlite"'],
			['PGSQL', '"PGSQL"'],
			['', '""'],
			[undefined, 'undefined'],
			[null, 'object'],
			[{ toString: () => 'pgsql' }, 'object'],
		] as const) {
			expect(() => assertPostgresDriver(driver)).toThrow(
				`Unsupported database driver ${named}; Strata supports PostgreSQL ("pgsql") only.`,
			);
		}
	});

	test('full-text search compiles to a PostgreSQL text-search predicate', () => {
		const built = buildSelectQuery(currentSqlDialect(), seatTable, {
			where: { name: { tsMatch: 'backend' } } as never,
		});

		expect(built.text).toContain("@@ plainto_tsquery('english', $1)");
		expect(built.params).toEqual(['backend']);
	});
});
