import { describe, expect, test } from 'bun:test';

import type { BoundModel } from '#core/database/definitions';
import { defineModel, field } from '#core/database/model';

import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

interface SoftArticle {
	id: number;
	title: string;
	deleted_at: Date | null;
	created_at: Date;
	updated_at: Date;
}

class FakeConnection {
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

class SoftArticleModelForTest extends defineModel({
	table: 'soft_articles',
	fields: {
		id: field.number(),
		title: field.string(),
		deleted_at: field.nullable(field.timestamp()),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
	softDeletes: true,
}) {
	static $fillable = ['title'];
}

async function fixture(
	connection: FakeConnection,
	work: (model: BoundModel<SoftArticle, 'id', SoftArticleModelForTest>) => Promise<void>,
) {
	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },

				models: [SoftArticleModelForTest],
			},
			connection,
		},
		(db) => work(db.model(SoftArticleModelForTest)),
	);
}

describe('Model soft deletes', () => {
	test('delete soft-deletes when table supports it', async () => {
		const connection = new FakeConnection();

		await fixture(connection, async (SoftArticleModel) => {
			const article = SoftArticleModel.hydrate({
				id: 1,
				title: 'Archived',
				deleted_at: null,
				created_at: new Date(),
				updated_at: new Date(),
			});

			connection.queue([
				{
					id: 1,
					title: 'Archived',
					deleted_at: new Date(),
					created_at: new Date(),
					updated_at: new Date(),
				},
			]);

			expect(await article.delete()).toBe(true);
			expect(connection.calls[0]?.query).toContain('UPDATE');
			expect(connection.calls[0]?.query).toContain('"deleted_at"');
		});
	});

	test('restore clears deleted_at', async () => {
		const connection = new FakeConnection();

		await fixture(connection, async (SoftArticleModel) => {
			const article = SoftArticleModel.hydrate({
				id: 1,
				title: 'Back',
				deleted_at: new Date(),
				created_at: new Date(),
				updated_at: new Date(),
			});

			connection.queue([
				{
					id: 1,
					title: 'Back',
					deleted_at: null,
					created_at: new Date(),
					updated_at: new Date(),
				},
			]);

			const restored = await article.restore();

			expect(restored?.get('deleted_at')).toBeNull();
		});
	});
});
