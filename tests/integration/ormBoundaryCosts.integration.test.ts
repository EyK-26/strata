import { expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';

import { SQL } from 'bun';

import { CORE_EXECUTION_OPERATIONS_TOKEN } from '#core/contracts/executionOperations';
import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import { valueService } from '#core/contracts/services';
import { createServiceToken, eraseServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import {
	type ModelObserver,
	modelObserverEffects,
	type ModelState,
} from '#core/database/definitions';
import { defineModel, field, getModelBinding, Model, modelTable } from '#core/database/model';
import type { DatabaseSession } from '#core/database/session';
import { DATABASE_MANAGER_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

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
	const RootObserver = createServiceToken<ModelObserver<Model<Row, 'id'>>>('root.retrieved');

	const SlowObserver = createServiceToken<ModelObserver<Model<Row, 'id'>>>('slow.retrieved');

	const item = (name: string) =>
		class extends defineModel({
			table: 'boundary_costs',
			fields: {
				id: field.number(),
				name: field.string(),
				stamp: field.timestamp(),
				meta: field.json<{ tags: string[] }>(),
				labels: field.json<string[]>(),
			},
			name,
		}) {
			static $guarded = [];
			static $timestamps = false;
		};

	const plain = item('Plain');

	const observed = item('Observed');

	const slow = item('Slow');

	class custom extends item('Custom') {
		constructor(...[state, binding]: ConstructorParameters<typeof plain>) {
			retained.push(state);
			state.attributes.name = 'constructed';
			super(state, binding);
		}
	}

	let calls = 0;

	// An application-owned query can perform asynchronous work without an extra ORM admission.
	async function allRows(session: DatabaseSession) {
		calls++;
		const rows = await session.table(modelTable(plain)).get();

		await Promise.resolve();

		return rows;
	}

	return {
		plain,
		observed,
		slow,
		custom,
		allRows,
		RootObserver,
		SlowObserver,
		calls: () => calls,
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
			[definitions.plain, definitions.custom, definitions.observed, definitions.slow],
			[
				modelObserverEffects(definitions.observed, definitions.RootObserver),
				modelObserverEffects(definitions.slow, definitions.SlowObserver),
			],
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
			const Item = db.model(definitions.plain);

			const records = db.table(modelTable(definitions.plain));

			for (const read of [
				() => Item.findOrFail(1),
				() => Item.query().findOrFail(1),
				() => Item.all(),
				() => Item.count(),
				() => records.findByIdOrThrow(1),
				() => records.first(),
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
			expect(await definitions.allRows(db)).toHaveLength(2);
			expect(definitions.calls()).toBe(1);
			expect(count()).toBe(2);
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

			let plain: Model<Row, 'id'>;

			let custom: Model<Row, 'id'>;

			try {
				plain = db.model(definitions.plain).newFromRecord(raw);
				expect(clone).toHaveBeenCalledTimes(8);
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
			expect(plain.get('meta').tags).toEqual(['initial']);
			expect(custom.get('meta').tags).toEqual(['initial']);
			expect(plain.get('stamp').getUTCFullYear()).toBe(2026);
			expect(custom.get('stamp').getUTCFullYear()).toBe(2026);
			plain.get('meta').tags.push('model');
			plain.get('labels').push('model');
			plain.get('stamp').setUTCFullYear(2027);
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

test('savepoint failure preserves outer writes and mutable snapshot restoration', async () => {
	await fixture(async ({ run, definitions }) => {
		await run(async (db) => {
			await db.transaction(async (outer) => {
				const Item = outer.model(definitions.plain);

				const entity = await Item.findOrFail(1);

				const marker = new Error('rollback nested write');

				await expect(
					outer.transaction(async (child) => {
						const selected = child.model(definitions.plain).bind(entity);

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
			const saved = await db.model(definitions.plain).findOrFail(1);

			expect(saved.get('meta').tags).toEqual(['one', 'outer']);
			expect(saved.get('stamp').getUTCFullYear()).toBe(2028);
		});
	});
});
