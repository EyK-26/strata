import { test } from 'bun:test';
import assert from 'node:assert/strict';

import {
	assertDefinition,
	defineModel,
	type ModelBinding,
	type ModelDefinition,
	type ModelState,
} from '@getstrata/core/database/definitions';
import { Model } from '@getstrata/core/database/model';
import { defineTable, type TableDefinition } from '@getstrata/core/database/table';

import { DATABASE_OWNERSHIP_TOKEN } from '#strata-orm-internal';

import {
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
	UNOPENED_POSTGRES,
} from '../helpers/isolatedPostgres';

type Row = { id: number; title: string };

class Note extends Model<Row, 'id'> {}

type Definition = ModelDefinition<Row, 'id', Note>;

function definition(name = 'BoundNotes'): Definition {
	return defineModel<Row, 'id', Note, readonly []>({
		name,
		table: defineTable<Row, 'id'>({
			name: 'bound_notes',
			primaryKey: 'id',
			columns: ['id', 'title'],
		}),
		dependencies: [],
		attributes: { timestamps: false },
		construct() {
			throw new Error('Definition validation must not construct a model');
		},
	});
}

test('BP1 definitions copy mutable metadata without executing model factories', () => {
	let constructions = 0;

	const table: TableDefinition<Row, 'id'> = {
		name: 'bound_notes',
		primaryKey: 'id',
		columns: ['id', 'title'],
		defaultOrderBy: [{ column: 'id', direction: 'asc' }],
	};

	const model = defineModel<Row, 'id', Note, readonly []>({
		name: 'BoundNotes',
		table,
		dependencies: [],
		attributes: { timestamps: false },
		construct() {
			constructions++;
			throw new Error('No constructor during definition preparation');
		},
	});

	table.name = 'mutated_notes';
	(table.columns as string[]).push('foreign');

	if (Array.isArray(table.defaultOrderBy)) {
		present(table.defaultOrderBy[0]).direction = 'desc';
	}

	assertDefinition(model, 'model');
	assert.equal(constructions, 0);
	assert.equal(model.table.name, 'bound_notes');
	assert.deepEqual(model.table.columns, ['id', 'title']);
	assert.deepEqual(model.table.defaultOrderBy, [{ column: 'id', direction: 'asc' }]);
	assert.equal(Object.isFrozen(model), true);
	assert.equal(Object.isFrozen(model.table), true);
	assert.equal(Object.isFrozen(model.table.columns), true);
});

test('BP1 definitions reject copied or prototype-spoofed authority identities', () => {
	const original = definition();

	assert.doesNotThrow(() => assertDefinition(original, 'model'));
	for (const spoof of [
		Object.freeze({ ...original }),
		Object.freeze(Object.create(original)),
		Object.freeze({ kind: 'model', name: original.name, table: original.table }),
	]) {
		assert.throws(() => assertDefinition(spoof, 'model'));
	}

	assert.notEqual(definition(), original, 'Equal names never establish equal definition identity');
});

test('BP1 metadata accessors and forged dependency tokens reject before callbacks', () => {
	let effects = 0;

	const input = {
		name: 'BadNotes',
		table: defineTable<Row, 'id'>({
			name: 'bad_notes',
			primaryKey: 'id',
			columns: ['id', 'title'],
		}),
		dependencies: [],
		attributes: { timestamps: false },
		construct() {
			effects++;
			throw new Error('No construction');
		},
	};

	const accessor = Object.defineProperty({ ...input }, 'name', {
		get() {
			effects++;

			return 'AccessorNotes';
		},
	});

	assert.throws(() => defineModel(accessor));
	assert.throws(() =>
		defineModel({ ...input, dependencies: [Object.freeze({ name: 'forged' })] as never }),
	);
	assert.equal(effects, 0);
});

import type { ResourceSpec } from '@getstrata/core/contracts/application';
import {
	resourceService,
	type ServiceDeclaration,
	valueService,
} from '@getstrata/core/contracts/services';
import { createServiceToken, type ServiceToken } from '@getstrata/core/contracts/token';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import type { RawPool } from '@getstrata/core/database/driverPorts';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

class LabelledNotes extends Model<Row, 'id'> {
	#label: string;
	constructor(state: ModelState<Row>, binding: ModelBinding<Row, 'id'>, label: string) {
		super(state, binding);
		this.#label = label;
	}
	label(): string {
		return this.#label;
	}
}

test('BP1 identical definitions bind private constructors and exact facade caches per application', async () => {
	const Label = createServiceToken<string>('bound.notes.label');

	let constructions = 0;

	const notes = defineModel<Row, 'id', LabelledNotes, readonly [typeof Label]>({
		name: 'LabelledNotes',
		table: defineTable<Row, 'id'>({
			name: 'bound_notes',
			primaryKey: 'id',
			columns: ['id', 'title'],
		}),
		dependencies: [Label],
		attributes: { timestamps: false },
		construct(state, binding, _source, label) {
			constructions++;

			return new LabelledNotes(state, binding, label);
		},
	});

	// Each application owns its database: both create and fill the same table.
	const databases = await createIsolatedPostgresDatabases(['b3_registry', 'b3_registry']);

	const bindingsFor = (index: number) =>
		createDatabaseBindings({
			default: 'main',
			models: [notes],
			connections: {
				main: isolatedConnection(present(databases[index])),
				other: UNOPENED_POSTGRES,
			},
		});

	const apps = ['first', 'second'].map((label, index) =>
		createApplication({
			providers: [isolatedPostgresProvider(present(databases[index]))],
			services: [valueService(Label, label), ...bindingsFor(index)],
		}),
	);

	try {
		await Promise.all(
			apps.map((app, index) => startIsolatedPostgresApplication(app, [present(databases[index])])),
		);
		assert.equal(constructions, 0, 'Preparation must not invoke per-session constructors');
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
					const model = db.model(notes);

					const entity = model.hydrate({ id: index + 1, title: '' });

					assert.equal(db.model(notes), model);
					assert.notEqual(db.connection('other').model(notes), model);
					db.connection('other')
						.model(notes)
						.hydrate({ id: index + 1, title: '' });
					await db.execute({
						text: 'CREATE TABLE bound_notes (id INTEGER PRIMARY KEY, title TEXT)',
						params: [],
					});
					await db.execute({
						text: 'INSERT INTO bound_notes VALUES ($1, $2)',
						params: [index + 1, entity.label()],
					});
					const result = await db.table(notes.table).get();

					await db.transaction(async (tx) => {
						assert.equal(tx.model(notes), tx.model(notes));
						assert.notEqual(tx.model(notes), model);
						tx.model(notes).hydrate({ id: index + 1, title: '' });
						await assert.rejects(
							async () => model.query().get(),
							'Root-bound authority must not route into a child',
						);
					});

					return { label: entity.label(), rows: result };
				}),
			),
		);

		assert.deepEqual(values, [
			{ label: 'first', rows: [{ id: 1, title: 'first' }] },
			{ label: 'second', rows: [{ id: 2, title: 'second' }] },
		]);
		assert.equal(constructions, 6, 'Each app constructs once for root, other pool and exact child');
	} finally {
		await Promise.all(apps.map((app) => app.stop()));
	}
});

import { service } from '@getstrata/core/contracts/services';

test('BP1 reused declarations still create a fresh immutable identity and pool per application', async () => {
	const notes = definition('ReusedNotes');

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

test('BP1 missing and captive definition dependencies reject before native pool effects', async () => {
	let callbacks = 0;

	let nativeOpens = 0;

	for (const kind of ['missing', 'captive'] as const) {
		const dependency = createServiceToken<string>(`bound.${kind}`);

		const notes = defineModel<Row, 'id', Note, readonly [typeof dependency]>({
			name: `Graph${kind}`,
			table: defineTable<Row, 'id'>({
				name: 'notes',
				primaryKey: 'id',
				columns: ['id', 'title'],
			}),
			dependencies: [dependency],
			attributes: { timestamps: false },
			construct(state, binding) {
				callbacks++;

				return new Note(state, binding);
			},
		});

		await assert.rejects(
			async () => {
				const bindings = createDatabaseBindings({
					default: 'main',
					models: [notes],
					connections: { main: UNOPENED_POSTGRES },
				});

				const app = createApplication({
					providers: [],
					services: [
						...(kind === 'captive'
							? [
									service(dependency, {
										lifetime: 'execution',
										dependencies: [],
										create: () => {
											callbacks++;

											return 'execution';
										},
									}),
								]
							: []),
						...bindings,
					],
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
		assert.equal(nativeOpens, 0, 'Graph rejection must happen before any native pool opens');
	}

	assert.equal(callbacks, 0, 'Neither definition nor execution dependency constructor may execute');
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

import {
	type AfterCommitModelListener,
	modelEffects,
	type TransactionalModelListener,
} from '@getstrata/core/database/definitions';

test('BP1 catalog listeners validate original definitions and dependency lifetime before native pools', async () => {
	const notes = definition('CatalogNotes');

	const outside = definition('UnregisteredCatalogNotes');

	const Tx = createServiceToken<TransactionalModelListener<Row, 'id'>>('catalog.transactional');

	const After = createServiceToken<AfterCommitModelListener<Row>>('catalog.afterCommit');

	const original = modelEffects(notes, [{ action: 'created', transactional: Tx }]);

	const connection = {
		default: 'main',
		connections: { main: UNOPENED_POSTGRES },
		models: [notes],
	};

	assert.throws(
		() => modelEffects(Object.freeze({ ...notes }), []),
		'Copied definitions cannot acquire listener authority',
	);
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
		'Catalog definition must be registered in this exact app graph',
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

class MetadataNote extends Model<Row, 'id'> {}

test('public declarations reject inert metadata violations before getters, constructors or native acquisition', async () => {
	let effects = 0;

	let nativeOpens = 0;

	const modelBase = {
		name: 'MetadataNote',
		table: defineTable<Row, 'id'>({
			name: 'metadata_notes',
			primaryKey: 'id',
			columns: ['id', 'title'],
		}),
		dependencies: [] as const,
		attributes: { timestamps: false },
		construct(state: ModelState<Row>, binding: ModelBinding<Row, 'id'>) {
			effects++;

			return new MetadataNote(state, binding);
		},
	};

	const original = defineModel(modelBase);

	type Selection = Pick<Parameters<typeof createDatabaseBindings>[0], 'models'>;

	const holes = new Array<string>(2);

	holes[0] = 'id';
	const accessorColumns = ['id', 'title'];

	Object.defineProperty(accessorColumns, '1', {
		get() {
			effects++;

			return 'title';
		},
	});
	const accessorInput = Object.defineProperty({ ...modelBase }, 'name', {
		get() {
			effects++;

			return 'bad';
		},
	});

	const candidates: Array<[string, () => Selection]> = [
		['null record', () => ({ models: [defineModel(null as never)] })],
		['array record', () => ({ models: [defineModel([] as never)] })],
		[
			'custom prototype',
			() => ({
				models: [defineModel(Object.assign(Object.create({ inherited: true }), modelBase))],
			}),
		],
		['accessor metadata', () => ({ models: [defineModel(accessorInput)] })],
		['empty name', () => ({ models: [defineModel({ ...modelBase, name: ' ' })] })],
		[
			'symbol metadata field',
			() => ({ models: [defineModel({ ...modelBase, [Symbol('foreign')]: true })] }),
		],
		[
			'nonarray columns',
			() => ({
				models: [defineModel({ ...modelBase, table: { ...modelBase.table, columns: 1 as never } })],
			}),
		],
		[
			'nonarray dependencies',
			() => ({ models: [defineModel({ ...modelBase, dependencies: {} as never })] }),
		],
		['nonarray model registration', () => ({ models: {} as never })],
		[
			'nonarray model aliases',
			() => ({ models: [defineModel({ ...modelBase, aliases: 'alias' as never })] }),
		],
		[
			'nonfunction model constructor',
			() => ({ models: [defineModel({ ...modelBase, construct: null as never })] }),
		],
		[
			'nonfunction model scope',
			() => ({ models: [defineModel({ ...modelBase, scopes: [null as never] })] }),
		],
		[
			'column hole',
			() => ({
				models: [
					defineModel({ ...modelBase, table: { ...modelBase.table, columns: holes as never } }),
				],
			}),
		],
		[
			'column accessor',
			() => ({
				models: [
					defineModel({
						...modelBase,
						table: { ...modelBase.table, columns: accessorColumns as never },
					}),
				],
			}),
		],
		[
			'missing primary key',
			() => ({
				models: [defineModel({ ...modelBase, table: { ...modelBase.table, columns: ['title'] } })],
			}),
		],
		[
			'nonfunction hook',
			() => ({ models: [defineModel({ ...modelBase, hooks: { hydrateRow: 1 } as never })] }),
		],
		[
			'invalid effect action',
			() => ({
				models: [defineModel({ ...modelBase, effects: [{ action: 'publish' }] as never })],
			}),
		],
		[
			'definition tuple hole',
			() => {
				const models = new Array<Definition>(2);

				models[0] = original;

				return { models };
			},
		],
		[
			'definition tuple accessor',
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
	];

	for (const [label, metadata] of [
		['unknown model metadata', { unexpected: true }],
		['nonarray fillable', { fillable: 'title' }],
		['nonfunction dehydration', { dehydrate: 1 }],
		['invalid timestamps', { timestamps: 'yes' }],
		['unknown cast', { casts: { title: 'unsupported' } }],
		['cast outside schema', { casts: { outside_schema: 'integer' } }],
		['unknown schema column', { fillable: ['outside_schema'] }],
	] as const) {
		candidates.push([
			label,
			() => ({
				models: [defineModel({ ...modelBase, attributes: metadata as never })],
			}),
		]);
	}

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
		assert.equal(effects, 0, `${label} must not execute metadata getters or constructors`);
	}
});

test('public soft-delete metadata snapshots and duplicate model identity checks are independent of constructors', () => {
	type SoftRow = { id: number; deleted_at: string | null };

	const storage = { column: 'deleted_at' as 'deleted_at' | 'id' };

	const table = defineTable<SoftRow, 'id'>({
		name: 'soft_notes',
		primaryKey: 'id',
		columns: ['id', 'deleted_at'],
		softDeletes: storage,
	});

	storage.column = 'id';
	const soft = defineModel({
		name: 'SoftNotes',
		table,
		dependencies: [] as const,
		attributes: { guarded: [], timestamps: false },
		construct: (state, binding) => new Model(state, binding),
	});

	assert.deepEqual(table.softDeletes, { column: 'deleted_at' });
	assert.deepEqual(soft.table.softDeletes, { column: 'deleted_at' });
	assert.equal(Object.isFrozen(soft.table.softDeletes), true);
	const first = definition('DuplicateNotes');

	const sameName = definition('DuplicateNotes');

	for (const [models, failure] of [
		[[first, first], /Duplicate model definition/],
		[[first, sameName], /Duplicate model alias/],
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

test('registered model factories cannot substitute a foreign selected binding or a plain object', async () => {
	let misplaced: Model<Row, 'id'> | undefined;

	let constructions = 0;

	const proper = defineModel({
		name: 'ProperFactory',
		table: defineTable<Row, 'id'>({
			name: 'factory_notes',
			primaryKey: 'id',
			columns: ['id', 'title'],
		}),
		dependencies: [] as const,
		attributes: { guarded: [], timestamps: false },
		construct: (state, binding) => new Model(state, binding),
	});

	const wrong = defineModel({
		name: 'WrongFactory',
		table: proper.table,
		dependencies: [] as const,
		attributes: { timestamps: false },
		construct() {
			constructions++;

			return present(misplaced);
		},
	});

	const shape = defineModel({
		name: 'PlainFactory',
		table: proper.table,
		dependencies: [] as const,
		attributes: { timestamps: false },
		construct() {
			constructions++;

			return {} as Model<Row, 'id'>;
		},
	});

	const database = await createIsolatedPostgres('b3_registry');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			default: 'main',
			connections: { main: isolatedConnection(database), other: UNOPENED_POSTGRES },
			models: [proper, wrong, shape],
		}),
	});

	await startIsolatedPostgresApplication(app, [database]);
	try {
		await app.run(async (scope) => {
			const selected = scope.resolve(DATABASE_SESSION_TOKEN);

			misplaced = selected.connection('other').model(proper).hydrate({ id: 5, title: 'foreign' });
			assert.throws(() => selected.model(wrong).newRecord({}), /wrong binding/);
			assert.throws(() => selected.model(shape).newRecord({}), /wrong binding/);
			assert.equal(constructions, 2);
			await selected.execute({
				text: 'CREATE TABLE factory_notes(id INTEGER PRIMARY KEY,title TEXT)',
				params: [],
			});
			assert.deepEqual(
				(await selected.model(proper).create({ id: 1, title: 'valid factory' })).data,
				{ id: 1, title: 'valid factory' },
			);
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});
