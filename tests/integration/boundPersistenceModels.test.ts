import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { CORE_EXECUTION_OWNERSHIP_TOKEN } from '#core/contracts/executionOwnership';
import { valueService } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import { type ModelObserver, modelObserverEffects } from '#core/database/definitions';
import type { DatabaseConnectionOptions } from '#core/database/driverPorts';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';
import { DATABASE_SESSION_TOKEN } from '#core/database/tokens';
import { createApplication } from '#core/runtime/application';

import { getTableBinding } from '../../src/core/database/tableQuery';
import { bounded, deferred, pending } from '../fixtures/applicationOwnershipSupport';
import {
	createIsolatedPostgres,
	createIsolatedPostgresDatabases,
	isolatedConnection,
	isolatedPostgresProvider,
	startIsolatedPostgresApplication,
	UNOPENED_POSTGRES,
} from '../helpers/isolatedPostgres';

type Row = { id: number; title: string; stamp?: Date; payload?: Buffer };

class Note extends defineModel({
	table: 'bound_notes',
	fields: {
		id: field.number(),
		title: field.string(),
		stamp: field.timestamp(),
		payload: field.binary(),
	},
}) {
	static $fillable = ['title'];
	static $timestamps = false;
	#memo = 'native-private-memo';
	memo(): string {
		return this.#memo;
	}
}

type Observer = ReturnType<typeof createServiceToken<ModelObserver<Note>>>;

/** A class of its own on each call, so each application registers one declaration. */
function model() {
	return class BoundNote extends Note {};
}

function declarations(
	note: typeof Note,
	extra: (typeof Note)[] = [],
	connections: { main: DatabaseConnectionOptions; other: DatabaseConnectionOptions } = {
		main: UNOPENED_POSTGRES,
		other: UNOPENED_POSTGRES,
	},
	observers: readonly Observer[] = [],
) {
	return createDatabaseBindings({
		models: [note, ...extra],
		modelEffects: observers.map((observer) => modelObserverEffects(note, observer)),
		main: connections.main,
		operations: { connection: connections.other, token: otherPool },
	});
}

/** Declarations whose two connections are fresh databases that stopping the application drops. */
async function isolatedDeclarations(note: typeof Note, observers: readonly Observer[] = []) {
	const [main, other] = await createIsolatedPostgresDatabases(['b3_models', 'b3_models']);

	return {
		databases: [main, other],
		providers: [isolatedPostgresProvider(main), isolatedPostgresProvider(other)],
		services: declarations(
			note,
			[],
			{ main: isolatedConnection(main), other: isolatedConnection(other) },
			observers,
		),
	};
}

const NOTES_TABLE =
	'CREATE TABLE bound_notes (id SERIAL PRIMARY KEY, title TEXT, stamp TEXT, payload BYTEA)';

/** PostgreSQL results are arrays with result metadata; compare only the rows. */
function rowsOf<T>(rows: Promise<readonly T[]>): Promise<T[]> {
	return rows.then((result) => [...result]);
}

const otherPool = createServiceToken<DatabaseSession>('models.other');

test('BP2 binding copies expired source snapshots and clears loaded relations', async () => {
	const note = model();

	const sharedBindings = declarations(note, [Note]);

	const app = createApplication({ providers: [], services: sharedBindings });

	const foreign = createApplication({ providers: [], services: sharedBindings });

	await Promise.all([app.start(), foreign.start()]);
	let source!: Note;

	try {
		await app.run({ kind: 'command', workspace: { id: 1 } }, (scope) => {
			source = scope
				.resolve(DATABASE_SESSION_TOKEN)
				.model(note)
				.hydrate({
					id: 1,
					title: 'original',
					stamp: new Date('2020-01-01T00:00:00Z'),
					payload: Buffer.from([1, 2]),
				});
			source.setLoaded('untrustedOldRelation', { owner: 'source branch' });
			source.makeHidden('payload');
		});
		await app.run({ kind: 'command', workspace: { id: 1 } }, (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			const copy = db.model(note).bind(source);

			assert.notEqual(copy, source);
			assert.equal(copy.memo(), 'native-private-memo');
			assert.equal(copy.loaded('untrustedOldRelation'), undefined);
			assert.equal('payload' in copy.toArray(), false);
			assert.notEqual(copy.get('stamp'), source.get('stamp'));
			assert.notEqual(copy.get('payload'), source.get('payload'));
			present(copy.get('stamp')).setUTCFullYear(2030);
			present(copy.get('payload'))[0] = 9;
			copy.set('title', 'target edit');
			assert.equal(present(source.get('stamp')).getUTCFullYear(), 2020);
			assert.equal(present(source.get('payload'))[0], 1);
			assert.equal(source.get('title'), 'original');
			assert.throws(() => scope.resolve(otherPool).model(note).bind(source));
			assert.throws(
				() => db.model(Note).bind(source),
				'Identical subclass/row cannot substitute another model definition',
			);
		});
		await foreign.run({ kind: 'command', workspace: { id: 1 } }, (scope) => {
			assert.throws(() => scope.resolve(DATABASE_SESSION_TOKEN).model(note).bind(source));
		});
		await app.run({ kind: 'command', workspace: { id: 2 } }, (scope) => {
			assert.throws(() => scope.resolve(DATABASE_SESSION_TOKEN).model(note).bind(source));
		});
		assert.throws(() => source.set('title', 'expired edit'));
		await assert.rejects(async () => source.update({ title: 'stale terminal edit' }));
		assert.equal(source.get('title'), 'original', 'Stale terminal rejects before local edits');
	} finally {
		await Promise.all([app.stop(), foreign.stop()]);
	}
});

test('BP3 entity latch admits owned observer edits and rejects recursive, sibling and bind mutations', async () => {
	const Observer = createServiceToken<ModelObserver<Note>>('bound.note.observer');

	const note = model();

	const entered = deferred();

	const release = deferred();

	const isolated = await isolatedDeclarations(note, [Observer]);

	const app = createApplication({
		providers: isolated.providers,
		services: [
			valueService(Observer, {
				async saving(entity) {
					entity.set('title', 'owned observer edit');
					await assert.rejects(entity.save(), 'Recursive terminal mutation must not enter SQL');
					entered.resolve();
					await release.promise;
				},
			}),
			...isolated.services,
		],
	});

	await startIsolatedPostgresApplication(app, isolated.databases);
	try {
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			await db.execute({
				text: NOTES_TABLE,
				params: [],
			});
			await db.execute({
				text: "INSERT INTO bound_notes (id, title) VALUES (1, 'before')",
				params: [],
			});
			const entity = await db.model(note).findOrFail(1);

			const saving = entity.save();

			try {
				await bounded(entered.promise);
				await pending(saving);
				assert.throws(() => entity.set('title', 'outsider edit'));
				assert.throws(() => entity.fill({ title: 'outsider fill' }));
				await assert.rejects(entity.save());
				assert.throws(
					() => db.model(note).bind(entity),
					"Inspect the source binding's active mutation latch",
				);
				await db.transaction((tx) => {
					assert.throws(
						() => tx.model(note).bind(entity),
						'A different target registry must inspect the source latch',
					);
				});
			} finally {
				release.resolve();
			}
			await bounded(saving);
			entity.set('title', 'editable after joined settlement');
			const rows = await db.execute<{ title: string }>({
				text: 'SELECT title FROM bound_notes WHERE id = 1',
				params: [],
			});

			assert.deepEqual([...rows], [{ title: 'owned observer edit' }]);
			assert.equal(entity.get('title'), 'editable after joined settlement');
		});
	} finally {
		release.resolve();
		await app.stop();
	}
});

test('BP5 confirmed outer rollback restores released child creates without calling user methods', async () => {
	const Observer = createServiceToken<ModelObserver<Note>>('bound.rollback.observer');

	let hooks = 0;

	const note = model();

	const isolated = await isolatedDeclarations(note, [Observer]);

	const app = createApplication({
		providers: isolated.providers,
		services: [
			valueService(Observer, {
				creating() {
					hooks++;
				},
				created() {
					hooks++;
				},
			}),
			...isolated.services,
		],
	});

	await startIsolatedPostgresApplication(app, isolated.databases);
	const created: Note[] = [];

	try {
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			await db.execute({
				text: NOTES_TABLE,
				params: [],
			});
			await db.transaction(async (outer) => {
				await outer.transaction(async (child) => {
					for (const title of ['first', 'second']) {
						const entity = await child.model(note).create({ title });

						assert.equal(entity.$exists, true);
						assert.equal(typeof entity.id, 'number');
						entity.set('title', `${title} later intentional edit`);
						created.push(entity);
					}
				});
				assert.equal(
					created.every((entity) => entity.$exists),
					true,
					'Confirmed RELEASE has not rolled anything back',
				);
				assert.equal(hooks, 4);
				outer.requestRollback();
			});
			assert.equal(hooks, 4, 'Framework rollback does not replay user observers');
			assert.deepEqual(
				created.map((entity) => ({
					exists: entity.$exists,
					id: entity.id,
					title: entity.get('title'),
				})),
				[
					{ exists: false, id: undefined, title: 'first later intentional edit' },
					{ exists: false, id: undefined, title: 'second later intentional edit' },
				],
			);
			assert.deepEqual(
				await rowsOf(db.execute({ text: 'SELECT id FROM bound_notes', params: [] })),
				[],
			);
		});
	} finally {
		await app.stop();
	}
});

import { getModelBinding } from '#core/database/modelAccess';
// Deliberately exercise source-private controller history, never a public restore API.
import {
	attachSessionIdentity,
	createMutationPorts,
	getBindingPorts,
} from '#core/database/ormInternal';

test('a session identity attaches once and cannot be replaced', async () => {
	const app = createApplication({ providers: [], services: declarations(model()) });

	await app.start();
	try {
		await app.run(async (scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			assert.throws(
				() =>
					attachSessionIdentity(db, {
						app: {},
						execution: {},
						pool: {},
						configuredPool: {},
						ciphers: new Map(),
						transactional: false,
						modelSelection: true,
						workspace: undefined,
						signal: new AbortController().signal,
						assertActive: () => {},
						run: async (work) => work(),
					}),
				/Session identity already attached/,
			);
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});

test('model binding rejects unattached handles and seals edits during pending mutation admission', async () => {
	assert.throws(() => getBindingPorts({} as never), /Unattached database binding/);
	const app = createApplication({ providers: [] });

	await app.start();

	try {
		await app.run(async (scope) => {
			const ownership = scope.resolve(CORE_EXECUTION_OWNERSHIP_TOKEN);

			const ports = createMutationPorts(ownership, () => {});

			const entity = {};

			const admission = deferred();

			const saved = ports.mutate(
				entity,
				async (work) => {
					await admission.promise;

					return work();
				},
				() => {
					ports.assertEditable(entity);

					return 'owner edit';
				},
			);

			try {
				assert.throws(() => ports.assertEditable(entity), /Model mutation is pending/);
			} finally {
				admission.resolve();
			}
			assert.equal(await saved, 'owner edit');
			assert.doesNotThrow(() => ports.assertEditable(entity));
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});

test('a relation to an unregistered model rejects before issuing SQL', async () => {
	const note = model();

	const app = createApplication({ providers: [], services: declarations(note) });

	await app.start();

	try {
		await app.run((scope) => {
			const db = scope.resolve(DATABASE_SESSION_TOKEN);

			const entity = db.model(note).newRecord({ title: 'unsaved' });

			assert.throws(() => entity.hasMany(model()), /not registered in this application/);
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});

test('BP5 rollback attempts every LIFO restore after a strict falsy failure and preserves native rollback', async () => {
	const note = model();

	const isolated = await isolatedDeclarations(note);

	const app = createApplication({
		providers: isolated.providers,
		services: isolated.services,
	});

	const calls: string[] = [];

	let entity!: Note;

	await startIsolatedPostgresApplication(app, isolated.databases);
	try {
		const outcome = await app
			.run(async (scope) => {
				const db = scope.resolve(DATABASE_SESSION_TOKEN);

				await db.execute({
					text: NOTES_TABLE,
					params: [],
				});
				await assert.rejects(async () =>
					db.transaction(async (tx) => {
						const port = getBindingPorts(
							getModelBinding(tx.model(note).newRecord({ title: 'port owner' })),
						);

						port.registerRestore(() => {
							calls.push('first');

							return undefined;
						});
						entity = await tx.model(note).create({ title: 'retry intent' });
						entity.set('title', 'later edit');
						Object.defineProperty(entity, 'set', {
							value() {
								throw new Error('Rollback must never call virtual set');
							},
						});
						port.registerRestore(() => {
							calls.push('falsy');
							throw false;
						});
						port.registerRestore(() => {
							calls.push('last');

							return undefined;
						});
						tx.requestRollback();
					}),
				);
				assert.deepEqual(calls, ['last', 'falsy', 'first']);
				assert.equal(entity.$exists, false);
				assert.equal(entity.id, undefined);
				assert.equal(entity.get('title'), 'later edit');
				assert.deepEqual(
					await rowsOf(db.execute({ text: 'SELECT id FROM bound_notes', params: [] })),
					[],
				);
			})
			.then(
				(value) => ({ ok: true as const, value }),
				(error) => ({ ok: false as const, error }),
			);

		assert.equal(
			outcome.ok,
			false,
			'Inspected transaction error cannot recover a strict restore occurrence',
		);

		if (!outcome.ok) {
			assert.equal(
				outcome.error,
				false,
				'The opaque falsy restore failure occurs once, without reinsertion',
			);
		}

		assert.equal(
			(await app.stop()).successful,
			true,
			'Confirmed rollback permits safe pin and application disposal',
		);
	} finally {
		await app.stop();
	}
});

function present<T>(value: T | undefined | null): T {
	assert.ok(value !== undefined && value !== null);

	return value;
}

test('a model constructor cannot substitute another selected binding or a plain object', async () => {
	const proper = model();

	let misplaced: Note | undefined;

	let constructors = 0;

	class WrongBinding extends Note {
		constructor(...args: ConstructorParameters<typeof Note>) {
			super(...args);
			constructors++;

			// biome-ignore lint/correctness/noConstructorReturn: a constructor that hands back another object is the case under test.
			return present(misplaced) as WrongBinding;
		}
	}

	class PlainObject extends Note {
		constructor(...args: ConstructorParameters<typeof Note>) {
			super(...args);
			constructors++;

			// biome-ignore lint/correctness/noConstructorReturn: a constructor that hands back another object is the case under test.
			return {} as PlainObject;
		}
	}

	const bad = [WrongBinding, PlainObject];

	const app = createApplication({ providers: [], services: declarations(proper, bad) });

	await app.start();
	try {
		await app.run((scope) => {
			const selected = scope.resolve(DATABASE_SESSION_TOKEN);

			misplaced = scope.resolve(otherPool).model(proper).newRecord({ title: 'foreign owner' });
			for (const definition of bad) {
				assert.throws(
					() => selected.model(definition).newRecord({ title: 'must not bind' }),
					/wrong binding/,
				);
			}

			assert.equal(constructors, 2);
			const valid = selected.model(proper).newRecord({ title: 'original binding' });

			assert.equal(valid.memo(), 'native-private-memo');
			assert.equal(valid.get('title'), 'original binding');
			assert.equal(present(misplaced).get('title'), 'foreign owner');
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});

test('public root and transaction bindings always return rejected Promises after admission expires', async () => {
	type Binding = import('#core/database/definitions').TableBinding<Row, 'id'>;

	const definition = defineTable<Row, 'id'>({
		name: 'promise_admission',
		primaryKey: 'id',
		columns: ['id', 'title'],
	});

	const database = await createIsolatedPostgres('b3_models');

	const app = createApplication({
		providers: [isolatedPostgresProvider(database)],
		services: createDatabaseBindings({
			main: isolatedConnection(database),
		}),
	});

	let root: Binding | undefined;

	let transaction: Binding | undefined;

	let work = 0;

	const returned = <T>(invoke: () => Promise<T>): Promise<T> => {
		let promise: Promise<T> | undefined;

		assert.doesNotThrow(() => {
			promise = invoke();
		}, 'TableBinding.run promises failure rather than throwing synchronously');
		assert.ok(promise instanceof Promise);

		return promise;
	};

	await startIsolatedPostgresApplication(app, [database]);
	try {
		await app.run(async (scope) => {
			const database = scope.resolve(DATABASE_SESSION_TOKEN);

			await database.execute({
				text: 'CREATE TABLE promise_admission(id INTEGER PRIMARY KEY,title TEXT)',
				params: [],
			});
			root = getTableBinding(database.table(definition));
			const active = returned(() =>
				present(root).run(() => {
					work++;

					return 'root body';
				}),
			);

			assert.equal(work, 0, 'Valid operation bodies are not invoked inline');
			assert.equal(await active, 'root body');
			await database.transaction(async (child) => {
				transaction = getTableBinding(child.table(definition));
				const activeChild = returned(() =>
					present(transaction).run(() => {
						work++;

						return 'child body';
					}),
				);

				assert.equal(work, 1);
				assert.equal(await activeChild, 'child body');
			});
			const denied = returned(() =>
				present(transaction).run(async () => {
					work++;
					await present(transaction).session.execute({
						text: "INSERT INTO promise_admission VALUES (1,'late child')",
						params: [],
					});
				}),
			);

			await assert.rejects(denied, (error) => {
				assert.ok(error instanceof Error);
				assert.equal(Reflect.get(error, 'code'), 'DATABASE_TRANSACTION_SCOPE');
				assert.equal(Reflect.get(error, 'data'), undefined);
				assert.equal(Reflect.get(error, 'cause'), undefined);

				return true;
			});
			assert.equal(work, 2);
		});
		const denied = returned(() =>
			present(root).run(async () => {
				work++;
				await present(root).session.execute({
					text: "INSERT INTO promise_admission VALUES (2,'late root')",
					params: [],
				});
			}),
		);

		await assert.rejects(denied, (error) => {
			assert.ok(error instanceof Error);
			assert.equal(Reflect.get(error, 'code'), 'APPLICATION_SCOPE_EXPIRED');
			assert.equal(Reflect.get(error, 'cause'), undefined);

			return true;
		});
		assert.equal(work, 2);
		await app.run(async (scope) =>
			assert.deepEqual(
				await rowsOf(
					scope
						.resolve(DATABASE_SESSION_TOKEN)
						.execute({ text: 'SELECT id FROM promise_admission', params: [] }),
				),
				[],
			),
		);
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});

test('model mutation failure and a real deadline release the latch for same-entity retry and fresh binding', async () => {
	const Observer = createServiceToken<ModelObserver<Note>>('mutation admission recovery');

	const definition = model();

	const observerFailure = new Error('ordinary asynchronous observer failure');

	let mode: 'fail' | 'deadline' | 'pass' = 'fail';

	let signal: AbortSignal | undefined;

	let deadlineReason: unknown;

	const deadlineEntered = deferred();

	const isolated = await isolatedDeclarations(definition, [Observer]);

	const app = createApplication({
		providers: isolated.providers,
		services: [
			valueService(Observer, {
				async saving() {
					if (mode === 'fail') {
						await Promise.resolve();
						throw observerFailure;
					}

					if (mode === 'deadline') {
						const active = present(signal);

						deadlineEntered.resolve();
						await new Promise<void>((resolve) => {
							const ended = () => {
								deadlineReason = active.reason;
								resolve();
							};

							if (active.aborted) {
								ended();
							} else {
								active.addEventListener('abort', ended, { once: true });
							}
						});
					}
				},
			}),
			...isolated.services,
		],
	});

	await startIsolatedPostgresApplication(app, isolated.databases);
	let source: Note | undefined;

	try {
		await app.run(async (scope) => {
			const database = scope.resolve(DATABASE_SESSION_TOKEN);

			await database.execute({
				text: NOTES_TABLE,
				params: [],
			});
			const selected = database.model(definition);

			const entity = selected.newRecord({ title: 'retry intent' });

			await assert.rejects(entity.save(), (error) => error === observerFailure);
			entity.set('title', 'retry accepted');
			assert.equal(selected.bind(entity).get('title'), 'retry accepted');
			mode = 'pass';
			await entity.save();
			assert.equal(entity.$exists, true);
		});
		mode = 'deadline';
		const expired = app
			.run({ kind: 'command', deadlineAtMs: Date.now() + 500 }, async (scope) => {
				signal = scope.context.signal;
				source = scope
					.resolve(DATABASE_SESSION_TOKEN)
					.model(definition)
					.newRecord({ title: 'deadline intent' });
				const saving = source.save();

				await bounded(deadlineEntered.promise, 'real deadline mutation observer admission');
				await assert.rejects(saving, (error) => error === deadlineReason);
			})
			.then(
				() => ({ ok: true as const }),
				(error) => ({ ok: false as const, error }),
			);

		const outcome = await bounded(expired, 'real deadline mutation settles', 3000);

		// The operation's original deadline failure was explicitly observed above;
		// handling it does not invent an additional root-execution failure.
		assert.equal(outcome.ok, true);
		assert.ok(deadlineReason instanceof Error);
		assert.equal(Reflect.get(deadlineReason, 'code'), 'EXECUTION_DEADLINE');
		mode = 'pass';
		await app.run(async (scope) => {
			const database = scope.resolve(DATABASE_SESSION_TOKEN);

			assert.deepEqual(
				await rowsOf(
					database.execute({ text: 'SELECT title FROM bound_notes ORDER BY id', params: [] }),
				),
				[{ title: 'retry accepted' }],
			);
			const recovered = database.model(definition).bind(present(source));

			assert.equal(recovered.$exists, false);
			assert.equal(recovered.get('title'), 'deadline intent');
			await recovered.save();
			assert.deepEqual(
				await rowsOf(
					database.execute({ text: 'SELECT title FROM bound_notes ORDER BY id', params: [] }),
				),
				[{ title: 'retry accepted' }, { title: 'deadline intent' }],
			);
		});
	} finally {
		assert.equal((await app.stop()).successful, true);
	}
});
