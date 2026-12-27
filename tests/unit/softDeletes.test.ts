import { describe, expect, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { type AfterCommitModelListener, modelEffects } from '#core/database/definitions';
import { defineModel, field } from '#core/database/model';
import { buildSelectQuery } from '#core/database/query';
import { defineTable } from '#core/database/table';

import { withBoundDatabase, withTables } from '../helpers/boundTableHarness';
import type { DatabaseConnection } from '../helpers/databaseConnection';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

type SoftRecord = {
	id: number;
	name: string;
	deleted_at: Date | null;
};

const softTable = defineTable<SoftRecord, 'id'>({
	name: 'soft_item',
	primaryKey: 'id',
	columns: ['id', 'name', 'deleted_at'],
	softDeletes: true,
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

describe('soft delete query scoping', () => {
	test('excludes trashed rows by default', () => {
		const { text } = buildSelectQuery(softTable);

		expect(text).toContain('"soft_item"."deleted_at" IS NULL');
	});

	test('includes trashed rows when withTrashed is enabled', () => {
		const { text } = buildSelectQuery(softTable, { withTrashed: true });

		expect(text).not.toContain('"soft_item"."deleted_at" IS NULL');
	});

	test('returns only trashed rows when onlyTrashed is enabled', () => {
		const { text } = buildSelectQuery(softTable, { onlyTrashed: true });

		expect(text).toContain('"soft_item"."deleted_at" IS NOT NULL');
	});
});

describe('soft delete table', () => {
	test('soft deletes by setting deleted_at instead of removing the row', async () => {
		const connection = new FakeConnection();

		await withTables(connection, [softTable] as const, async ([table]) => {
			const deletedAt = new Date('2026-01-01T00:00:00.000Z');

			connection.queue([
				{
					id: 1,
					name: 'Alpha',
					deleted_at: deletedAt,
				},
			]);

			const result = await table.deleteById(1);

			expect(result).toBe(true);
			expect(connection.calls[0]?.query).toContain('UPDATE');
			expect(connection.calls[0]?.query).toContain('"deleted_at"');
			expect(connection.calls[0]?.params[1]).toBe(1);
		});
	});

	test('dispatches model effects through model writes', async () => {
		const connection = new FakeConnection();

		const events: string[] = [];

		const listener =
			createServiceToken<
				AfterCommitModelListener<{ id: number; name: string; deleted_at: Date | null }>
			>('created');

		class SoftEvents extends defineModel({
			table: 'soft_item',
			fields: {
				id: field.number(),
				name: field.string(),
				deleted_at: field.timestamp().nullable(),
			},
		}) {
			static $timestamps = false;
			static $fillable = ['id', 'name', 'deleted_at'] as const;
		}

		await withBoundDatabase(
			{
				definition: {
					default: 'main',
					connections: { main: UNOPENED_POSTGRES },
					models: [SoftEvents],
					modelEffects: [modelEffects(SoftEvents, [{ action: 'created', afterCommit: listener }])],
				},
				connection,
				services: [
					valueService(listener, () => {
						events.push('created');
					}),
				],
			},
			async (database) => {
				connection.queue([{ id: 1, name: 'Alpha', deleted_at: null }]);
				await database.model(SoftEvents).create({ id: 1, name: 'Alpha', deleted_at: null });
				expect(events).toEqual(['created']);
			},
		);
	});
});
