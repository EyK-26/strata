import { describe, expect, test } from 'bun:test';

import { buildIncrementQuery, buildSelectQuery, buildUpsertQuery } from '#core/database/query';
import { postgresDialect } from '#core/database/sqlDialects';
import { defineTable } from '#core/database/table';

import { withTables } from '../../helpers/boundTableHarness';
import type { DatabaseConnection } from '../../helpers/databaseConnection';

type Counter = {
	id: number;
	slug: string;
	hits: number;
};

const counterTable = defineTable<Counter, 'id'>({
	name: 'counters',
	primaryKey: 'id',
	columns: ['id', 'slug', 'hits'],
});

class FakeConnection implements DatabaseConnection {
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

describe('upsert', () => {
	test('postgres uses ON CONFLICT DO UPDATE with excluded', () => {
		const { text } = buildUpsertQuery(postgresDialect, counterTable, { slug: 'a', hits: 1 }, [
			'slug',
		]) as unknown as { text: string };

		expect(text).toContain('ON CONFLICT ("slug") DO UPDATE SET');
		expect(text).toContain('"hits" = excluded."hits"');
	});

	test('an empty update list becomes DO NOTHING', () => {
		const { text } = buildUpsertQuery(
			postgresDialect,
			counterTable,
			{ slug: 'a' },
			['slug'],
			[],
		) as unknown as { text: string };

		expect(text).toContain('ON CONFLICT ("slug") DO NOTHING');
	});

	test('conflict columns are excluded from the update set by default', () => {
		const { text } = buildUpsertQuery(postgresDialect, counterTable, { slug: 'a', hits: 1 }, [
			'slug',
		]) as unknown as { text: string };

		expect(text).not.toContain('"slug" = excluded."slug"');
	});

	test('values are bound, never inlined', () => {
		const { params } = buildUpsertQuery(postgresDialect, counterTable, { slug: 'a', hits: 1 }, [
			'slug',
		]) as unknown as { params: unknown[] };

		expect(params).toEqual(['a', 1]);
	});

	test('no values or no conflict columns is an error', () => {
		expect(() => buildUpsertQuery(postgresDialect, counterTable, {}, ['slug'])).toThrow(
			/without any column/,
		);
		expect(() => buildUpsertQuery(postgresDialect, counterTable, { slug: 'a' }, [])).toThrow(
			/without any conflict/,
		);
	});

	test('an update column without an insert value is refused', () => {
		for (const values of [{ slug: 'a' }, { slug: 'a', hits: undefined }]) {
			expect(() =>
				buildUpsertQuery(postgresDialect, counterTable, values, ['slug'], ['hits']),
			).toThrow('Upsert updateColumns includes hits without a defined insert value.');
		}
	});

	test('the table query returns null when a DO NOTHING upsert changes nothing', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [counterTable] as const, async ([counterQuery]) => {
			connection.queue([]);

			const result = await counterQuery.upsert({ slug: 'a' }, ['slug'], []);

			expect(result).toBeNull();
		});
	});
});

describe('increment and decrement', () => {
	test('increment emits a self-referential assignment', () => {
		const { text, params } = buildIncrementQuery(
			postgresDialect,
			counterTable,
			1,
			'hits',
			5,
		) as unknown as { text: string; params: unknown[] };

		expect(text).toContain('"hits" = "hits" + $1');
		expect(params).toEqual([5, 1]);
	});

	test('extra columns are set alongside the counter', () => {
		const { text } = buildIncrementQuery(postgresDialect, counterTable, 1, 'hits', 1, {
			slug: 'b',
		} as never) as unknown as { text: string };

		expect(text).toContain('"slug" = $2');
	});

	test('decrement passes a negative amount', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [counterTable] as const, async ([counterQuery]) => {
			connection.queue([{ id: 1, slug: 'a', hits: 4 }]);

			await counterQuery.decrementById(1, 'hits', 5);

			expect(connection.calls[0]?.params).toEqual([-5, 1]);
		});
	});

	test('an unknown column is rejected', () => {
		expect(() => buildIncrementQuery(postgresDialect, counterTable, 1, 'nope' as never, 1)).toThrow(
			/Unknown column/,
		);
	});

	test('a non-finite amount is rejected', () => {
		expect(() => buildIncrementQuery(postgresDialect, counterTable, 1, 'hits', Number.NaN)).toThrow(
			/finite/,
		);
		expect(() =>
			buildIncrementQuery(postgresDialect, counterTable, 1, 'hits', Number.POSITIVE_INFINITY),
		).toThrow(/finite/);
	});
});

describe('subquery counts', () => {
	test('the subquery is aliased and its placeholders are renumbered before the where clause', () => {
		const { text, params } = buildSelectQuery(postgresDialect, counterTable, {
			select: [
				{ kind: 'column', table: 'counters', column: 'id' },
				{
					kind: 'subqueryCount',
					sql: 'SELECT COUNT(*) FROM "hits" WHERE "hits"."cid" = "counters"."id" AND "hits"."ok" = $1',
					params: [true],
					as: 'hits_count',
				},
			],
			where: { slug: 'a' },
		} as never) as unknown as { text: string; params: unknown[] };

		expect(text).toContain('AS "hits_count"');
		expect(text).toContain('"hits"."ok" = $1');
		expect(text).toContain('"counters"."slug" = $2');
		expect(params).toEqual([true, 'a']);
	});
});

describe('chunkById', () => {
	test('walks keyset pages and stops when a page is short', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [counterTable] as const, async ([counterQuery]) => {
			connection.queue([
				{ id: 1, slug: 'a', hits: 0, __strata_keyset_0: '1' },
				{ id: 2, slug: 'b', hits: 0, __strata_keyset_0: '2' },
			]);
			connection.queue([{ id: 3, slug: 'c', hits: 0, __strata_keyset_0: '3' }]);

			const seen: number[][] = [];

			await counterQuery.chunkById(2, async (rows) => {
				seen.push(rows.map((row) => row.id));

				return undefined;
			});

			expect(seen).toEqual([[1, 2], [3]]);
			expect(connection.calls[0]?.query).not.toContain('OFFSET');
			expect(connection.calls[1]?.params).toEqual(['2']);
		});
	});

	test('a row without its key ends the walk with an error', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [counterTable] as const, async ([counterQuery]) => {
			connection.queue([{ slug: 'a', hits: 0 }]);

			await expect(counterQuery.chunkById(1, async () => undefined)).rejects.toThrow(
				'primary key value in every row',
			);
		});
	});

	test('returning false stops the walk', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [counterTable] as const, async ([counterQuery]) => {
			connection.queue([
				{ id: 1, slug: 'a', hits: 0, __strata_keyset_0: '1' },
				{ id: 2, slug: 'b', hits: 0, __strata_keyset_0: '2' },
			]);

			let pages = 0;

			await counterQuery.chunkById(2, async () => {
				pages += 1;

				return false;
			});

			expect(pages).toBe(1);
			expect(connection.calls).toHaveLength(1);
		});
	});

	test('an empty table invokes the callback zero times', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [counterTable] as const, async ([counterQuery]) => {
			connection.queue([]);

			let pages = 0;

			await counterQuery.chunkById(2, async () => {
				pages += 1;

				return undefined;
			});

			expect(pages).toBe(0);
		});
	});

	test('a non-positive chunk size is rejected', async () => {
		await withTables(new FakeConnection(), [counterTable] as const, async ([counterQuery]) => {
			await expect(counterQuery.chunkById(0, async () => undefined)).rejects.toThrow(
				/positive integer/,
			);
		});
	});
});
