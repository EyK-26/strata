import { expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import { CORE_EXECUTION_OPERATIONS_TOKEN } from '@getstrata/core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '@getstrata/core/contracts/executionOwnership';
import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken, eraseServiceToken } from '@getstrata/core/contracts/token';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import {
	defineModel,
	defineRepository,
	type ModelObserver,
	type ModelState,
} from '@getstrata/core/database/definitions';
import { createModel, getModelBinding, Model } from '@getstrata/core/database/model';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { DATABASE_MANAGER_TOKEN } from '@getstrata/core/database/tokens';
import type { QueryOptions } from '@getstrata/core/database/types';
import { createApplication } from '@getstrata/core/runtime/application';
import { SQL } from 'bun';

import { prepareRegistry, snapshotRegistry } from '../../src/core/database/modelRegistry';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createDatabaseSession } from '../../src/core/database/sessionFactory';
import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { isolatedConnection, withIsolatedPostgres } from '../helpers/isolatedPostgres';

type Row = {
	id: number;
	name: string;
	stamp: Date;
	meta: { tags: string[] };
	labels: string[];
};

function declarations(retained: ModelState<Row>[]) {
	const table = {
		name: 'boundary_costs',
		primaryKey: 'id' as const,
		columns: ['id', 'name', 'stamp', 'meta', 'labels'] as const,
	};

	const attributes = {
		guarded: [],
		timestamps: false,
		casts: { stamp: 'datetime', meta: 'json' } as const,
	};

	const RootObserver = createServiceToken<ModelObserver<Model<Row, 'id'>>>('root.retrieved');

	const SlowObserver = createServiceToken<ModelObserver<Model<Row, 'id'>>>('slow.retrieved');

	const builtin = createModel<Row, 'id'>({ name: 'Builtin', table, attributes });

	const observed = createModel<Row, 'id'>({
		name: 'Observed',
		table,
		attributes,
		observers: [RootObserver],
	});

	const slow = createModel<Row, 'id'>({
		name: 'Slow',
		table,
		attributes,
		observers: [SlowObserver],
	});

	const custom = defineModel({
		name: 'Custom',
		repository: builtin.repository,
		dependencies: [],
		attributes,
		construct: (state, binding) => {
			retained.push(state);
			state.attributes.name = 'constructed';

			return new Model(state, binding);
		},
	});

	let overridden = 0;

	class CustomRepository extends BaseRepository<Row, 'id'> {
		override async findAll(options: QueryOptions<Row> = {}) {
			overridden++;
			const rows = await super.findAll(options);

			await Promise.resolve();

			return rows;
		}
	}

	const customRepository = defineRepository({
		name: 'custom.repository',
		table,
		dependencies: [],
		create: (binding) => new CustomRepository(binding),
	});

	return {
		builtin,
		observed,
		slow,
		custom,
		customRepository,
		RootObserver,
		SlowObserver,
		overrides: () => overridden,
	};
}

async function fixture(
	work: (context: {
		app: ReturnType<typeof createApplication>;
		definitions: ReturnType<typeof declarations>;
		retained: ModelState<Row>[];
		run<T>(work: (db: DatabaseSession) => Promise<T>): Promise<T>;
		count(): number;
		reset(): void;
		setRetrieved(root: () => void, slow: () => Promise<void>): void;
	}) => Promise<void>,
) {
	await withIsolatedPostgres(async (isolated) => {
		const seed = new SQL({ ...postgresUrlOptions(isolated.url), max: 1 });

		try {
			await seed.unsafe(`CREATE TABLE boundary_costs (
				id INTEGER PRIMARY KEY, name TEXT, stamp TIMESTAMPTZ, meta JSONB, labels TEXT[]
			)`);
			await seed.unsafe(`INSERT INTO boundary_costs VALUES
				(1, 'one', '2026-01-01', '{"tags":["one"]}', ARRAY['one']),
				(2, 'two', '2026-01-02', '{"tags":["two"]}', ARRAY['two'])`);
		} finally {
			await seed.close();
		}
		const retained: ModelState<Row>[] = [];

		const definitions = declarations(retained);

		let rootRetrieved = () => {};

		let slowRetrieved = async () => {};

		const app = createApplication({
			providers: [],
			services: [
				...createDatabaseBindings({
					default: 'main',
					connections: { main: isolatedConnection(isolated) },
				}),
				valueService(definitions.RootObserver, { retrieved: () => rootRetrieved() }),
				valueService(definitions.SlowObserver, { retrieved: () => slowRetrieved() }),
			],
		});

		const snapshot = snapshotRegistry(
			[
				definitions.builtin.repository,
				definitions.observed.repository,
				definitions.slow.repository,
				definitions.customRepository,
			],
			[definitions.builtin, definitions.custom, definitions.observed, definitions.slow],
		);

		const identity = Object.freeze({});

		let count = 0;

		await app.start();
		try {
			const run = <T>(work: (db: DatabaseSession) => Promise<T>) =>
				app.run((scope) => {
					const operations = scope.resolve(CORE_EXECUTION_OPERATIONS_TOKEN);

					const prepared = prepareRegistry(
						snapshot,
						snapshot.dependencies.map((token) => scope.resolve(eraseServiceToken(token))),
						identity,
					);

					const db = createDatabaseSession(
						scope.resolve(DATABASE_MANAGER_TOKEN),
						scope.context,
						{
							assertActive: operations.assertActive,
							operation: (body) => {
								count++;

								return operations.operation(body);
							},
						},
						scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN),
						prepared,
					);

					return work(db);
				});

			await work({
				app,
				definitions,
				retained,
				run,
				count: () => count,
				reset: () => {
					count = 0;
				},
				setRetrieved(root, slow) {
					rootRetrieved = root;
					slowRetrieved = slow;
				},
			});
		} finally {
			expect((await app.stop()).successful).toBe(true);
		}
	}, 'orm_boundaries');
}

test('native read terminals admit one ORM operation plus the real SQL operation', async () => {
	await fixture(async ({ run, reset, count, definitions }) => {
		await run(async (db) => {
			const Item = db.model(definitions.builtin);

			const repository = db.repository(definitions.builtin.repository);

			for (const read of [
				() => Item.findOrFail(1),
				() => Item.query().findOrFail(1),
				() => Item.all(),
				() => Item.count(),
				() => repository.findByIdOrThrow(1),
				() => repository.query().first(),
			]) {
				reset();
				await read();
				expect(count()).toBe(2);
			}

			reset();
			await expect(Item.findOrFail(999)).rejects.toThrow();
			expect(count()).toBe(2);
			reset();
			const rows = await Promise.all([Item.findOrFail(1), Item.findOrFail(2)]);

			expect(rows.map((row) => row.id)).toEqual([1, 2]);
			expect(count()).toBe(4);
			reset();
			expect(await db.repository(definitions.customRepository).query().get()).toHaveLength(2);
			expect(definitions.overrides()).toBe(1);
			expect(count()).toBe(3);
		});
	});
});

test('hydration clones only mutable slot boundaries and keeps custom state plain and isolated', async () => {
	await fixture(async ({ run, definitions, retained }) => {
		await run(async (db) => {
			const raw: Row = {
				id: 1,
				name: 'raw',
				stamp: new Date('2026-01-01'),
				meta: { tags: ['initial'] },
				labels: ['initial'],
			};

			const clone = spyOn(globalThis, 'structuredClone');

			let builtin: Model<Row, 'id'>;

			let custom: Model<Row, 'id'>;

			try {
				builtin = db.model(definitions.builtin).newFromRecord(raw);
				expect(clone).toHaveBeenCalledTimes(4);
				clone.mockClear();
				custom = db.model(definitions.custom).newFromRecord(raw);
				expect(clone).toHaveBeenCalledTimes(8);
			} finally {
				clone.mockRestore();
			}
			const state = retained[0];

			assert.ok(state);
			expect(custom.get('name')).toBe('constructed');
			expect(raw.name).toBe('raw');
			expect(state.original.name).toBe('raw');
			expect(Object.getOwnPropertyDescriptor(state, 'attributes')?.get).toBeUndefined();
			expect(Object.getOwnPropertyDescriptor(state, 'attributes')?.enumerable).toBe(true);
			expect(Object.keys(state)).toContain('original');
			state.attributes.meta?.tags.push('retained');
			state.original.labels?.push('retained');
			raw.meta.tags.push('caller');
			raw.labels.push('caller');
			raw.stamp.setUTCFullYear(2030);
			expect(builtin.get('meta').tags).toEqual(['initial']);
			expect(custom.get('meta').tags).toEqual(['initial']);
			expect(builtin.get('stamp').getUTCFullYear()).toBe(2026);
			expect(custom.get('stamp').getUTCFullYear()).toBe(2026);
			builtin.get('meta').tags.push('model');
			builtin.get('labels').push('model');
			builtin.get('stamp').setUTCFullYear(2027);
			expect(custom.get('meta').tags).toEqual(['initial']);
			expect(state.attributes.meta?.tags).toEqual(['initial', 'retained']);
			const direct = new Model(state, getModelBinding(custom));

			state.attributes.meta?.tags.push('after-direct');
			expect(direct.get('meta').tags).toEqual(['initial', 'retained']);
		});
	});
});

test('observer-started work keeps its own ownership through asynchronous hydration', async () => {
	await fixture(async ({ run, reset, count, definitions, setRetrieved }) => {
		const entered = deferred<void>();

		const release = deferred<void>();

		let complete = false;

		const running = run(async (db) => {
			setRetrieved(
				() => {
					void db.model(definitions.slow).findOrFail(2);
				},
				async () => {
					entered.resolve();
					await release.promise;
				},
			);
			reset();
			await db.model(definitions.observed).findOrFail(1);
		}).then(() => {
			complete = true;
		});

		try {
			await bounded(entered.promise, 'observer-started native hydration');
			expect(count()).toBe(4);
			expect(complete).toBe(false);
		} finally {
			release.resolve();
			await running;
		}
		expect(complete).toBe(true);
	});
});

test('savepoint failure preserves outer writes and built-in mutable snapshot restoration', async () => {
	await fixture(async ({ run, definitions }) => {
		await run(async (db) => {
			await db.transaction(async (outer) => {
				const Item = outer.model(definitions.builtin);

				const entity = await Item.findOrFail(1);

				const marker = new Error('rollback nested write');

				await expect(
					outer.transaction(async (child) => {
						const selected = child.model(definitions.builtin).bind(entity);

						selected.get('meta').tags.push('nested');
						await selected.save();
						throw marker;
					}),
				).rejects.toBe(marker);
				expect((await Item.findOrFail(1)).get('meta').tags).toEqual(['one']);
				entity.get('meta').tags.push('outer');
				entity.get('stamp').setUTCFullYear(2028);
				await entity.save();
			});
			const saved = await db.model(definitions.builtin).findOrFail(1);

			expect(saved.get('meta').tags).toEqual(['one', 'outer']);
			expect(saved.get('stamp').getUTCFullYear()).toBe(2028);
		});
	});
});
