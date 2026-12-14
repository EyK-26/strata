import { describe, expect, test } from 'bun:test';

import { currentSqlDialect, dialectFor, runWithSqlDialect } from '@getstrata/core/database/dialect';
import { SQL } from 'bun';

import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

const SAMPLE = new Date('2026-09-20T18:41:51.597Z');

describe('dialect timestampValue', () => {
	test('postgres keeps ISO-8601 because TIMESTAMPTZ parses it', () => {
		expect(dialectFor('pgsql').timestampValue(SAMPLE)).toBe('2026-09-20T18:41:51.597Z');
	});
});

describe('currentSqlDialect', () => {
	test('requires an explicit context', () => {
		expect(() => currentSqlDialect().timestampValue(SAMPLE)).toThrow(
			'SQL dialect context is required',
		);
	});
	test('follows the active dialect', () => {
		runWithSqlDialect('pgsql', () => {
			expect(currentSqlDialect().timestampValue(SAMPLE)).toBe('2026-09-20T18:41:51.597Z');
		});
	});

	test('renders the current time', () => {
		runWithSqlDialect('pgsql', () => {
			const before = Date.now();

			const rendered = currentSqlDialect().timestampValue(new Date());

			expect(rendered).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
			expect(new Date(rendered).getTime()).toBeGreaterThanOrEqual(before);
		});
	});
});

describe('postgres nowExpression matches timestampValue', () => {
	test('renders the current instant in a form timestampValue parses back', async () => {
		await withIsolatedPostgres(async (database) => {
			const sql = new SQL({ url: database.url, database: database.name, max: 1 });

			try {
				const [row] = await sql.unsafe(
					`SELECT to_char(${dialectFor('pgsql').nowExpression()} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
				);

				expect(row.now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
				expect(Math.abs(new Date(row.now).getTime() - Date.now())).toBeLessThan(5_000);
			} finally {
				await sql.close();
			}
		}, 'b4_dialect_now');
	});

	test('an expired timestampValue is not greater than now and a future one is', async () => {
		await withIsolatedPostgres(async (database) => {
			const sql = new SQL({ url: database.url, database: database.name, max: 1 });

			try {
				const dialect = dialectFor('pgsql');

				const expired = dialect.timestampValue(new Date(Date.now() - 60 * 60 * 1000));

				const future = dialect.timestampValue(new Date(Date.now() + 60 * 60 * 1000));

				const [row] = await sql.unsafe(
					`SELECT ($1::timestamptz > ${dialect.nowExpression()}) AS expired_valid, ($2::timestamptz > ${dialect.nowExpression()}) AS future_valid`,
					[expired, future],
				);

				expect(row.expired_valid).toBe(false);
				expect(row.future_valid).toBe(true);
			} finally {
				await sql.close();
			}
		}, 'b4_dialect_cmp');
	});
});
