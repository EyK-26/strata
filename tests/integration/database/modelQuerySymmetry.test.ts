import { describe, expect, test } from 'bun:test';

import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import {
	type BoundModel,
	type ModelObserver,
	modelObserverEffects,
} from '#core/database/definitions';
import { defineModel, field, Model } from '#core/database/model';
import { loadNested } from '#core/database/modelQuery';

import { withBoundDatabase } from '../../helpers/boundTableHarness';
import { UNOPENED_POSTGRES } from '../../helpers/isolatedPostgres';

type Ticket = {
	id: number;
	title: string;
	status: string | null;
	queue_id: number;
};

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

class TicketEntity extends defineModel({
	table: 'tickets',
	fields: {
		id: field.number(),
		title: field.string(),
		status: field.nullable(field.string()),
		queue_id: field.number(),
	},
}) {
	static $fillable = ['title', 'status', 'queue_id'];
}

async function withTicket(
	connection: FakeConnection,
	observer: ModelObserver<TicketEntity>,
	work: (model: BoundModel<Ticket, 'id', TicketEntity>) => Promise<void>,
) {
	const Observer = createServiceToken<ModelObserver<TicketEntity>>('ticket-observer');

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },

				models: [TicketEntity],
				modelEffects: [modelObserverEffects(TicketEntity, Observer)],
			},
			connection,
			services: [valueService(Observer, observer)],
		},
		(db) => work(db.model(TicketEntity)),
	);
}

describe('ModelQuery reaches the TableQuery surface', () => {
	test('whereNotNull is available on a model chain', async () => {
		const connection = new FakeConnection();

		await withTicket(connection, {}, async (TicketModel) => {
			connection.queue([]);

			await (async () => {
				await TicketModel.query().whereNotNull('status').get();
			})();

			expect(connection.calls[0]?.query).toContain('IS NOT NULL');
		});
	});

	test('whereNotIn is available on a model chain', async () => {
		const connection = new FakeConnection();

		await withTicket(connection, {}, async (TicketModel) => {
			connection.queue([]);

			await (async () => {
				await TicketModel.query().whereNotIn('status', ['closed']).get();
			})();

			expect(connection.calls[0]?.query).toContain('NOT IN');
			expect(connection.calls[0]?.params).toEqual(['closed']);
		});
	});

	test('join and leftJoin are available on a model chain', async () => {
		const connection = new FakeConnection();

		await withTicket(connection, {}, async (TicketModel) => {
			connection.queue([]);
			connection.queue([]);

			await (async () => {
				await TicketModel.query().join('tickets.queue_id', 'queues.id').get();
				await TicketModel.query().leftJoin('tickets.queue_id', 'queues.id').get();
			})();

			expect(connection.calls[0]?.query).toContain('INNER JOIN');
			expect(connection.calls[1]?.query).toContain('LEFT JOIN');
		});
	});

	test('groupBy and having are available on a model chain', async () => {
		const connection = new FakeConnection();

		await withTicket(connection, {}, async (TicketModel) => {
			connection.queue([]);

			await (async () => {
				await TicketModel.query().groupBy('status').having({ status: 'open' }).get();
			})();

			expect(connection.calls[0]?.query).toContain('GROUP BY');
			expect(connection.calls[0]?.query).toContain('HAVING');
		});
	});

	test('paginate returns hydrated models and pagination meta', async () => {
		const connection = new FakeConnection();

		await withTicket(connection, {}, async (TicketModel) => {
			connection.queue([{ count: '1' }]);
			connection.queue([{ id: 1, title: 'First', status: 'open', queue_id: 2 }]);

			const page = await TicketModel.query().paginate({ page: 1, perPage: 10 });

			expect(page.data).toHaveLength(1);
			expect(page.data[0]).toBeInstanceOf(Model);
			expect(page.data[0]?.toObject().title).toBe('First');
			expect(page.meta.total).toBe(1);
		});
	});

	test('paginate runs retrieved observers like get does', async () => {
		const connection = new FakeConnection();

		const retrieved: number[] = [];

		await withTicket(
			connection,
			{
				retrieved: () => {
					retrieved.push(1);
				},
			},
			async (TicketModel) => {
				connection.queue([{ count: '1' }]);
				connection.queue([{ id: 1, title: 'First', status: 'open', queue_id: 2 }]);

				await TicketModel.query().paginate({ page: 1, perPage: 10 });

				expect(retrieved).toEqual([1]);
			},
		);
	});
});

test('a custom relation count refuses malformed SQL before touching the database', async () => {
	const connection = new FakeConnection();

	class BrokenRelation extends defineModel({
		table: 'tickets',
		fields: {
			id: field.number(),
			title: field.string(),
			status: field.nullable(field.string()),
			queue_id: field.number(),
		},
	}) {
		malformed() {
			const relation = this.hasMany(BrokenRelation, 'queue_id');

			Object.defineProperty(relation, 'toExistsClause', {
				value: () => ({ sql: 'DELETE FROM tickets', params: [] }),
			});

			return relation;
		}

		impostor() {
			return { toExistsClause: () => ({ sql: 'DELETE FROM tickets', params: [] }) };
		}
	}

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },

				models: [BrokenRelation],
			},
			connection,
		},
		async (db) => {
			expect(() =>
				db
					.model(BrokenRelation)
					.query()
					.withCount('impostor' as never),
			).toThrow('did not return a relation query');
			expect(() => db.model(BrokenRelation).query().withCount('malformed')).toThrow(
				'unexpected subquery shape',
			);
			expect(connection.calls).toEqual([]);
		},
	);
});

test('empty nested-load names leave the existing model untouched without querying', async () => {
	let effects = 0;

	const unexpected = () => {
		effects++;
		throw new Error('No effect expected');
	};

	const model = {
		constructor: {},
		loaded: unexpected,
		toObject: unexpected,
		setLoaded: unexpected,
		load: async () => unexpected(),
	};

	await expect(loadNested(model, '')).resolves.toBeUndefined();
	expect(effects).toBe(0);
});
