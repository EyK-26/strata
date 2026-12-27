import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { modelEffects } from '#core/database/definitions';
import { defineModel, field, type Model, modelTable } from '#core/database/model';
import { DATABASE_OWNERSHIP_TOKEN } from '#core/database/ormInternal';

import {
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
	UNOPENED_POSTGRES,
} from '../helpers/isolatedPostgres';

type Row = { id: number; title: string };

/** A new class on each call: equal names never make two declarations one. */
function declaration(name = 'BoundNotes') {
	return class extends defineModel({
		table: 'bound_notes',
		fields: { id: field.number(), title: field.string() },
		name,
	}) {
		static $timestamps = false;
	};
}

test('BP1 declarations copy mutable metadata without building a record', () => {
	const fields = { id: field.number(), title: field.string() };

	const defaultOrderBy = [{ column: 'id' as const, direction: 'asc' as 'asc' | 'desc' }];

	const options = { table: 'bound_notes', fields, defaultOrderBy };

	const Notes = defineModel(options);

	options.table = 'mutated_notes';
	Object.assign(fields, { foreign: field.string() });
	present(defaultOrderBy[0]).direction = 'desc';

	const table = modelTable(Notes);

	assert.equal(table.name, 'bound_notes');
	assert.deepEqual(table.columns, ['id', 'title']);
	assert.deepEqual(table.defaultOrderBy, [{ column: 'id', direction: 'asc' }]);
	assert.equal(Object.isFrozen(table), true);
	assert.equal(Object.isFrozen(table.columns), true);
});

test('BP1 the registry takes model classes only', () => {
	for (const impostor of [
		Object.freeze({ kind: 'model', name: 'Notes', table: modelTable(declaration()) }),
		class Lookalike {},
	]) {
		assert.throws(
			() =>
				createDatabaseBindings({
					default: 'main',
					connections: { main: UNOPENED_POSTGRES },
					models: [impostor as never],
				}),
			TypeError,
		);
	}
});

import type { ResourceSpec } from '#core/contracts/application';
import { resourceService, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken, type ServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import type { RawPool } from '#core/database/driverPorts';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

test('BP1 identical declarations bind private state and exact facade caches per application', async () => {
	let constructions = 0;

	class Notes extends declaration('LabelledNotes') {
		#seen = ++constructions;
		seen(): number {
			return this.#seen;
		}
	}

	// Each application owns its database: both create and fill the same table.
	const databases = await createIsolatedPostgresDatabases(['b3_registry', 'b3_registry']);

	const bindingsFor = (index: number) =>
		createDatabaseBindings({
			default: 'main',
			models: [Notes],
			connections: {
				main: isolatedConnection(present(databases[index])),
				other: UNOPENED_POSTGRES,
			},
		});

	const apps = [0, 1].map((index) =>
		createApplication({
			providers: [isolatedPostgresProvider(present(databases[index]))],
			services: bindingsFor(index),
		}),
	);

	try {
		await Promise.all(
			apps.map((app, index) => startIsolatedPostgresApplication(app, [present(databases[index])])),
		);
		assert.equal(constructions, 0, 'Preparation must not build a record');
		const identities = await Promise.all(
			apps.map((app) => app.run((scope) => scope.resolve(DATABASE_OWNERSHIP_TOKEN))),
		);

		const firstIdentity = present(identities[0]);

		const secondIdentity = present(identities[1]);

		assert.notEqual(
			firstIdentity.app,
			secondIdentity.app,
			'Each application has a fresh immutable app identity',
		);
		assert.notEqual(
			firstIdentity.connections.main,
			secondIdentity.connections.main,
			'Configured pool identity belongs to each application',
		);
		assert.equal(Object.isFrozen(firstIdentity), true);
		assert.equal(Object.isFrozen(firstIdentity.connections.main), true);
		const values = await Promise.all(
			apps.map((app, index) =>
				app.run(async (scope) => {
					const db = scope.resolve(DATABASE_SESSION_TOKEN);

					assert.equal(db.connection('main'), db);
					const model = db.model(Notes);

					const entity = model.hydrate({ id: index + 1, title: '' });

					assert.equal(db.model(Notes), model);
					assert.notEqual(db.connection('other').model(Notes), model);
					db.connection('other')
						.model(Notes)
						.hydrate({ id: index + 1, title: '' });
					await db.execute({
						text: 'CREATE TABLE bound_notes (id INTEGER PRIMARY KEY, title TEXT)',
						params: [],
					});
					await db.execute({
						text: 'INSERT INTO bound_notes VALUES ($1, $2)',
						params: [index + 1, `app ${index + 1}`],
					});
					const result = await db.table(modelTable(Notes)).get();

					await db.transaction(async (tx) => {
						assert.equal(tx.model(Notes), tx.model(Notes));
						assert.notEqual(tx.model(Notes), model);
						tx.model(Notes).hydrate({ id: index + 1, title: '' });
						await assert.rejects(
							async () => model.query().get(),
							'Root-bound authority must not route into a child',
						);
					});

					return { own: entity.seen() > 0, rows: result };
				}),
			),
		);

		assert.deepEqual(values, [
			{ own: true, rows: [{ id: 1, title: 'app 1' }] },
			{ own: true, rows: [{ id: 2, title: 'app 2' }] },
		]);
		assert.equal(constructions, 6, 'Each app constructs once for root, other pool and exact child');
	} finally {
		await Promise.all(apps.map((app) => app.stop()));
	}
});

test('BP1 reused declarations still create a fresh immutable identity and pool per application', async () => {
	const notes = declaration('ReusedNotes');

	const sharedBindings = createDatabaseBindings({
		default: 'main',
		models: [notes],
		connections: { main: UNOPENED_POSTGRES, other: UNOPENED_POSTGRES },
	});

	const apps = [0, 1].map(() => createApplication({ providers: [], services: sharedBindings }));

	try {
		await Promise.all(apps.map((app) => app.start()));
		const identities = await Promise.all(
			apps.map((app) => app.run((scope) => scope.resolve(DATABASE_OWNERSHIP_TOKEN))),
		);

		const firstIdentity = present(identities[0]);

		const secondIdentity = present(identities[1]);

		assert.notEqual(firstIdentity.app, secondIdentity.app);
		assert.notEqual(
			firstIdentity.connections.main,
			secondIdentity.connections.main,
			'Configured pool identity belongs to each application, not declaration closure',
		);
		assert.notEqual(firstIdentity.connections.other, secondIdentity.connections.other);
		assert.equal(Object.isFrozen(firstIdentity), true);
		assert.equal(Object.isFrozen(firstIdentity.connections.main), true);
	} finally {
		await Promise.all(apps.map((app) => app.stop()));
	}
});

/** Overrides that count how many native pools the application opens. */
function countingPoolOpens(
	bindings: readonly ServiceDeclaration[],
	onOpen: () => void,
): ServiceDeclaration[] {
	return bindings.flatMap((item) =>
		item.kind === 'resource'
			? [
					resourceService(item.token as ServiceToken<RawPool>, {
						lifetime: 'application',
						dependencies: item.dependencies,
						create: (...dependencies) => {
							const descriptor = item.create(...(dependencies as never[])) as ResourceSpec<RawPool>;

							return {
								...descriptor,
								open(signal) {
									onOpen();

									return descriptor.open(signal);
								},
							};
						},
					}),
				]
			: [],
	);
}

function present<T>(value: T | undefined | null): T {
	assert.ok(value !== undefined && value !== null);

	return value;
}

import { service } from '#core/contracts/services';
import type {
	AfterCommitModelListener,
	TransactionalModelListener,
} from '#core/database/definitions';

test('BP1 catalog listeners validate registered classes and dependency lifetime before native pools', async () => {
	const notes = declaration('CatalogNotes');

	const outside = declaration('UnregisteredCatalogNotes');

	const Tx = createServiceToken<TransactionalModelListener<Row, 'id'>>('catalog.transactional');

	const After = createServiceToken<AfterCommitModelListener<Row>>('catalog.afterCommit');

	const original = modelEffects(notes, [{ action: 'created', transactional: Tx }]);

	const connection = {
		default: 'main',
		connections: { main: UNOPENED_POSTGRES },
		models: [notes],
	};

	assert.throws(
		() =>
			createDatabaseBindings({
				...connection,
				modelEffects: [Object.freeze({ ...original })],
			}),
		'Catalog shape cannot substitute original declaration identity',
	);
	assert.throws(
		() =>
			createDatabaseBindings({
				...connection,
				modelEffects: [modelEffects(outside, [])],
			}),
		'The model of a catalog entry must be registered in this exact app graph',
	);
	let callbacks = 0;

	let nativeOpens = 0;

	for (const listener of ['transactional', 'afterCommit'] as const) {
		for (const kind of ['missing', 'captive'] as const) {
			const effects = modelEffects(
				notes,
				listener === 'transactional'
					? [{ action: 'created', transactional: Tx }]
					: [{ action: 'created', afterCommit: After }],
			);

			const dependency =
				listener === 'transactional'
					? service(Tx, {
							lifetime: 'execution',
							dependencies: [],
							create: () => {
								callbacks++;

								return () => undefined;
							},
						})
					: service(After, {
							lifetime: 'execution',
							dependencies: [],
							create: () => {
								callbacks++;

								return () => undefined;
							},
						});

			await assert.rejects(
				async () => {
					const bindings = createDatabaseBindings({
						default: 'main',
						models: [notes],
						modelEffects: [effects],
						connections: { main: UNOPENED_POSTGRES },
					});

					const app = createApplication({
						providers: [],
						services: [...(kind === 'captive' ? [dependency] : []), ...bindings],
						overrides: countingPoolOpens(bindings, () => {
							nativeOpens++;
						}),
					});

					await app.start();
					await app.stop();
				},
				(error: unknown) =>
					error instanceof Error &&
					Reflect.get(error, 'code') ===
						`SERVICE_GRAPH_${kind === 'missing' ? 'MISSING' : 'CAPTIVE'}_DEPENDENCY`,
			);
			assert.equal(nativeOpens, 0, 'Listener graph validation precedes native pool creation');
		}
	}

	assert.equal(callbacks, 0);
});

test('public declarations reject inert metadata violations before getters or native acquisition', async () => {
	let effects = 0;

	let nativeOpens = 0;

	const base = () => ({
		table: 'metadata_notes',
		fields: { id: field.number(), title: field.string() },
	});

	const original = declaration('MetadataNote');

	type Selection = Pick<Parameters<typeof createDatabaseBindings>[0], 'models' | 'modelEffects'>;

	const declare = (options: unknown): Selection => ({ models: [defineModel(options as never)] });

	const withStatic = (name: string, value: unknown): Selection => {
		class Notes extends defineModel(base()) {}

		Object.defineProperty(Notes, name, { value });

		return { models: [Notes] };
	};

	const accessorOptions = Object.defineProperty(base(), 'table', {
		get() {
			effects++;

			return 'bad';
		},
	});

	const candidates: Array<[string, () => Selection]> = [
		['null record', () => declare(null)],
		['array record', () => declare([])],
		['custom prototype', () => declare(Object.assign(Object.create({ inherited: true }), base()))],
		['accessor options', () => declare(accessorOptions)],
		['empty name', () => declare({ ...base(), name: ' ' })],
		['empty table', () => declare({ ...base(), table: ' ' })],
		['symbol option', () => declare({ ...base(), [Symbol('foreign')]: true })],
		['unknown option', () => declare({ ...base(), unexpected: true })],
		['untyped field', () => declare({ ...base(), fields: { id: 'number' } })],
		['missing primary key', () => declare({ ...base(), fields: { title: field.string() } })],
		['nonarray model registration', () => ({ models: {} as never })],
		[
			'model array hole',
			() => {
				const models = new Array<typeof original>(2);

				models[0] = original;

				return { models };
			},
		],
		[
			'model array accessor',
			() => {
				const models = [original];

				Object.defineProperty(models, '0', {
					get() {
						effects++;

						return original;
					},
				});

				return { models };
			},
		],
		[
			'invalid effect action',
			() => ({
				models: [original],
				modelEffects: [modelEffects(original, [{ action: 'publish' as never }])],
			}),
		],
		['nonarray fillable', () => withStatic('$fillable', 'title')],
		['nonarray guarded', () => withStatic('$guarded', 'title')],
		['fillable names', () => withStatic('$fillable', [1])],
		['invalid timestamps', () => withStatic('$timestamps', 'yes')],
		['unknown cast', () => withStatic('$casts', { title: 'unsupported' })],
		['cast outside schema', () => withStatic('$casts', { outside_schema: 'integer' })],
		['unknown fillable column', () => withStatic('$fillable', ['outside_schema'])],
	];

	for (const [label, candidate] of candidates) {
		let app: ReturnType<typeof createApplication> | undefined;

		try {
			await assert.rejects(
				async () => {
					const selection = candidate();

					const bindings = createDatabaseBindings({
						default: 'main',
						connections: { main: UNOPENED_POSTGRES },
						...selection,
					});

					app = createApplication({
						providers: [],
						services: bindings,
						overrides: countingPoolOpens(bindings, () => {
							nativeOpens++;
						}),
					});
					await app.start();
				},
				TypeError,
				label,
			);
		} finally {
			if (app) {
				await app.stop();
			}
		}
		assert.equal(nativeOpens, 0, `${label} must reject before any native pool opens`);
		assert.equal(effects, 0, `${label} must not execute metadata getters`);
	}
});

test('public soft-delete metadata is copied and a model is registered once', () => {
	const storage = { column: 'deleted_at' as 'deleted_at' | 'id' };

	class Soft extends defineModel({
		table: 'soft_notes',
		fields: { id: field.number(), deleted_at: field.nullable(field.string()) },
		softDeletes: storage,
	}) {}

	storage.column = 'id';
	assert.deepEqual(modelTable(Soft).softDeletes, { column: 'deleted_at' });
	assert.equal(Object.isFrozen(modelTable(Soft).softDeletes), true);
	const first = declaration('DuplicateNotes');

	const sameName = declaration('DuplicateNotes');

	for (const [models, failure] of [
		[[first, first], /Duplicate model class/],
		[[first, sameName], /Duplicate model name/],
	] as const) {
		assert.throws(
			() =>
				createDatabaseBindings({
					default: 'main',
					connections: { main: UNOPENED_POSTGRES },
					models,
				}),
			failure,
		);
	}
});

test('a model constructor cannot substitute a foreign selected binding or a plain object', async () => {
	let misplaced: Model<Row, 'id'> | undefined;

	let constructions = 0;

	class Proper extends defineModel({
		table: 'factory_notes',
		fields: { id: field.number(), title: field.string() },
	}) {
		static $guarded = [];
		static $timestamps = false;
	}

	class Wrong extends Proper {
		constructor(...args: ConstructorParameters<typeof Proper>) {
			super(...args);
			constructions++;

			// biome-ignore lint/correctness/noConstructorReturn: a constructor that hands back another object is the case under test.
			return present(misplaced) as Wrong;
		}
	}

	class Shape extends Proper {
		constructor(...args: ConstructorParameters<typeof Proper>) {
			super(...args);
			constructions++;

			// biome-ignore lint/correctness/noConstructorReturn: a constructor that hands back another object is the case under test.
			return {} as Shape;
		}
	}

	const database = await createIsolatedPostgres('b3_registry');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: isolatedConnection(database), other: UNOPENED_POSTGRES },
			models: [Proper, Wrong, Shape],
		}),
	});

	await startIsolatedPostgresApplication(app, [database]);
	try {
		await app.run(async (scope) => {
			const selected = scope.resolve(DATABASE_SESSION_TOKEN);

			misplaced = selected.connection('other').model(Proper).hydrate({ id: 5, title: 'foreign' });
			assert.throws(() => selected.model(Wrong).newRecord({}), /wrong binding/);
			assert.throws(() => selected.model(Shape).newRecord({}), /wrong binding/);
			assert.equal(constructions, 2);
			await selected.execute({
				text: 'CREATE TABLE factory_notes(id INTEGER PRIMARY KEY,title TEXT)',
				params: [],
			});
			assert.deepEqual(
				(await selected.model(Proper).create({ id: 1, title: 'valid factory' })).data,
				{ id: 1, title: 'valid factory' },
			);
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});
