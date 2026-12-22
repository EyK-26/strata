import { describe, expect, test } from 'bun:test';

import { defineTable } from '@getstrata/core/database/table';
import type { TableQuery } from '@getstrata/core/database/tableQuery';

import type { DatabaseConnection } from '../../../src/core/database/connectionContracts';
import { withTables } from '../../helpers/boundTableHarness';

type Order = {
	id: number;
	total: number;
	status: string;
};

const orderTable = defineTable<Order, 'id'>({
	name: 'orders',
	primaryKey: 'id',
	columns: ['id', 'total', 'status'],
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

function withOrders(
	work: (fixture: { orders: TableQuery<Order, 'id'>; connection: FakeConnection }) => Promise<void>,
): Promise<void> {
	const connection = new FakeConnection();

	return withTables(connection, [orderTable] as const, ([orders]) => work({ orders, connection }));
}

describe('public aggregates', () => {
	test('sum emits SUM and preserves exact decimal text', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([{ value: '150.75' }]);

			expect(await orders.sum('total')).toBe('150.75');

			expect(connection.calls[0]?.query).toContain('SUM');
		});
	});

	test('avg does not round, so money and ratios survive', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([{ value: '2.4' }]);

			expect(await orders.avg('total')).toBe('2.4');

			expect(connection.calls[0]?.query).toContain('AVG');
		});
	});

	test('min and max emit their own aggregate', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([{ value: 1 }]);
			connection.queue([{ value: 99 }]);

			expect(await orders.min('total')).toBe(1);
			expect(await orders.max('total')).toBe(99);

			expect(connection.calls[0]?.query).toContain('MIN');
			expect(connection.calls[1]?.query).toContain('MAX');
		});
	});

	test('aggregates accept a where filter and bind its parameters', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([{ value: 10 }]);

			await orders
				.clone()
				.withOptions({ where: { status: 'paid' } })
				.sum('total');

			expect(connection.calls[0]?.query).toContain('WHERE');
			expect(connection.calls[0]?.params).toEqual(['paid']);
		});
	});

	test('an empty result set reads as zero rather than NaN', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([]);

			expect(await orders.sum('total')).toBe(0);
		});
	});

	test('aggregates quote the column, so identifiers stay safe', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([{ value: 1 }]);

			await orders.max('total');

			expect(connection.calls[0]?.query).toContain('"orders"."total"');
		});
	});
});

describe('query builder not-in sugar', () => {
	test('whereNotIn compiles to NOT IN', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([]);

			await orders.clone().whereNotIn('status', ['draft', 'void']).get();

			expect(connection.calls[0]?.query).toContain('NOT IN');
			expect(connection.calls[0]?.params).toEqual(['draft', 'void']);
		});
	});

	test('whereNotNull still compiles to IS NOT NULL', async () => {
		await withOrders(async ({ orders, connection }) => {
			connection.queue([]);

			await orders.clone().whereNotNull('status').get();

			expect(connection.calls[0]?.query).toContain('IS NOT NULL');
		});
	});
});
