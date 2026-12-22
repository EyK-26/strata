import { describe, expect, test } from 'bun:test';

import { op } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';

import type { DatabaseConnection } from '../../../src/core/database/connectionContracts';
import { withTables } from '../../helpers/boundTableHarness';

type Post = {
	id: number;
	title: string;
	published_at: Date;
};

const postTable = defineTable<Post, 'id'>({
	name: 'post',
	primaryKey: 'id',
	columns: ['id', 'title', 'published_at'],
	defaultOrderBy: { column: 'id', direction: 'ASC' },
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

describe('Table query chunk and cursor pagination', () => {
	test('chunk iterates result sets until callback stops or rows are exhausted', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [postTable] as const, async ([query]) => {
			const batches: number[][] = [];

			connection.queue([
				{ id: 1, title: 'One', published_at: new Date() },
				{ id: 2, title: 'Two', published_at: new Date() },
				{ id: 3, title: 'Three', published_at: new Date() },
			]);
			connection.queue([{ id: 3, title: 'Three', published_at: new Date() }]);

			await query.chunk(2, async (rows) => {
				batches.push(rows.map((row) => row.id));
			});

			expect(batches).toEqual([[1, 2], [3]]);
			expect(connection.calls).toHaveLength(2);
			expect(connection.calls[0]?.query).toContain('LIMIT 3');
			expect(connection.calls[0]?.query).not.toContain('OFFSET');
			expect(connection.calls[1]?.query).toContain('"post"."id" > $1');
			expect(connection.calls[1]?.params).toEqual([2]);
		});
	});

	test('chunk keeps OFFSET when ordered by a non-key column', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [postTable] as const, async ([query]) => {
			connection.queue([{ id: 1, title: 'A', published_at: new Date() }]);

			await query
				.clone()
				.withOptions({ orderBy: { title: 'asc' } })
				.chunk(2, async () => false);

			expect(connection.calls[0]?.query).toContain('OFFSET 0');
			expect(connection.calls[0]?.query).toContain('"post"."title"');
		});
	});

	test('cursorPaginate returns next cursor metadata for keyset pagination', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [postTable] as const, async ([query]) => {
			connection.queue([
				{ id: 11, title: 'Eleven', published_at: new Date() },
				{ id: 12, title: 'Twelve', published_at: new Date() },
				{ id: 13, title: 'Thirteen', published_at: new Date() },
			]);

			await expect(query.cursorPaginate({ perPage: 2, cursor: {} as never })).rejects.toThrow(
				'Cursor values must be',
			);
			expect(connection.calls).toHaveLength(0);
			const result = await query.cursorPaginate({ perPage: 2, cursor: 10 });

			expect(result.data).toHaveLength(2);
			expect(result.meta).toEqual({
				per_page: 2,
				next_cursor: 12,
				current_cursor: 10,
				has_more: true,
			});
			expect(connection.calls[0]?.query).toContain('"post"."id" > $1');
			expect(connection.calls[0]?.query).toContain('LIMIT 3');
		});
	});
});

describe('Table query offset, pagination and joins', () => {
	test('supports offset and paginate on fluent queries', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [postTable] as const, async ([query]) => {
			connection.queue([{ count: '42' }]);
			connection.queue([{ id: 21, title: 'Paged', published_at: new Date() }]);

			const result = await query.clone().offset(20).paginate({ page: 3, perPage: 10 });

			expect(result.meta.total).toBe(42);
			expect(result.data[0]?.title).toBe('Paged');
			expect(connection.calls[1]?.query).toContain('LIMIT 10 OFFSET 20');
		});
	});

	test('supports join and orWhere on fluent queries', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [postTable] as const, async ([query]) => {
			connection.queue([{ id: 1, title: 'Joined', published_at: new Date() }]);

			await query
				.clone()
				.join('post.id', 'author.post_id')
				.where({ title: op({ ilike: 'join' }) })
				.orWhere({ title: op({ ilike: 'query' }) })
				.get();

			expect(connection.calls[0]?.query).toContain('INNER JOIN "author"');
			expect(connection.calls[0]?.query).toContain('ILIKE');
			expect(connection.calls[0]?.query).toContain(' OR ');
		});
	});

	test('supports leftJoin, groupBy, and having on fluent queries', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [postTable] as const, async ([query]) => {
			connection.queue([{ id: 1, title: 'Grouped', published_at: new Date() }]);

			await query
				.clone()
				.leftJoin('post.id', 'author.post_id')
				.groupBy(['title'])
				.having({ title: op({ ilike: 'group' }) })
				.get();

			expect(connection.calls[0]?.query).toContain('LEFT JOIN "author"');
			expect(connection.calls[0]?.query).toContain('GROUP BY');
			expect(connection.calls[0]?.query).toContain('HAVING');
		});
	});
});

test('full-row options reject projection injection and standalone selections are detached', async () => {
	const connection = new FakeConnection();

	await withTables(connection, [postTable] as const, async ([query]) => {
		const unsafe = JSON.parse('{"select":[{"kind":"column","table":"post","column":"title"}]}');

		expect(() => query.withOptions(unsafe)).toThrow('project()');
		expect(() => query.select([])).toThrow('at least one');
		expect(() => query.select(JSON.parse('["missing"]'))).toThrow('Unknown projection column');
		expect(() => query.withSubqueryCount('title', 'SELECT 1')).toThrow('replace table columns');
		expect(connection.calls).toEqual([]);
		const columns: ('title' | 'id')[] = ['title'];

		const projected = query.select(columns);

		columns[0] = 'id';
		connection.queue([{ title: 'One' }]);
		expect(await projected.findById(1)).toEqual({ title: 'One' });
		expect(connection.calls[0]?.query).toStartWith('SELECT "post"."title" FROM');
		await query.get();
		const extra = { perPage: 2, select: unsafe.select };

		await query.cursorPaginate(extra);
		await query.keysetPaginate({ ...extra, orderBy: [{ column: 'id', direction: 'asc' }] });
		for (const call of connection.calls.slice(1)) {
			expect(call.query).toContain('"post"."published_at"');
		}
	});
});
