import { describe, expect, test } from 'bun:test';

import { op } from '#core/database/queryExpression';
import { buildSelectQuery } from '#core/database/querySelect';
import { quoteIdentifier, upsertSuffix } from '#core/database/querySql';
import { buildInsertQuery } from '#core/database/queryWrite';
import { defineTable } from '#core/database/table';

type Seat = { id: number; name: string };

const seatTable = defineTable<Seat, 'id'>({
	name: 'seats',
	primaryKey: 'id',
	columns: ['id', 'name'],
});

describe('PostgreSQL statement text', () => {
	test('names are double quoted and values use numbered placeholders', () => {
		const insert = buildInsertQuery(seatTable, { name: 'Backend' });

		expect(quoteIdentifier('users')).toBe('"users"');
		expect(insert.text).toContain('INSERT INTO "seats"');
		expect(insert.text).toContain('$1');
		expect(insert.text).toContain('RETURNING');
	});

	test('rejects unsafe identifiers', () => {
		expect(() => quoteIdentifier('users;drop')).toThrow('Invalid SQL identifier');
		expect(() => upsertSuffix(['id"'], [])).toThrow('Invalid SQL identifier');
		expect(() => upsertSuffix(['id'], ['name; --'])).toThrow('Invalid SQL identifier');
	});

	test('a conflict suffix does nothing or replaces the named columns', () => {
		expect(upsertSuffix(['id'], [])).toBe(' ON CONFLICT ("id") DO NOTHING');
		expect(upsertSuffix(['id'], ['name'])).toBe(
			' ON CONFLICT ("id") DO UPDATE SET "name" = excluded."name"',
		);
	});

	test('full-text search compiles to a PostgreSQL text-search predicate', () => {
		const built = buildSelectQuery(seatTable, {
			where: { name: op({ tsMatch: 'backend' }) } as never,
		});

		expect(built.text).toContain("@@ plainto_tsquery('english', $1)");
		expect(built.params).toEqual(['backend']);
	});
});
