import { accountRefusal } from './accountRefusal.ts';
import { RecordNotFoundError } from './errors';
import type { Model } from './model.ts';
import {
	acceptModelRecord,
	acceptRelationRecord,
	followModel,
	inspectModelState,
	type ModelPort,
} from './modelAccess.ts';
import {
	applyTimestampsOnCreate,
	applyTimestampsOnUpdate,
	assignableValues,
	assignedValues,
	changedAttributes,
	declaresAssignment,
	isMassAssignable,
	type LoadedAttributes,
	type ModelCasts,
	snapshotAttributes,
} from './modelAttributes.ts';
import { type ModelMapper, recordMapper } from './modelMapper.ts';
import { runObservers } from './modelObservers.ts';
import { getBindingPorts, type ModelBinding, type Session, takeInput } from './ormInternal';
import { assertWriteData } from './queryExpression.ts';
import { snapshotQueryPlan } from './queryPlanSnapshot.ts';
import { JsonScalarParameter } from './querySql.ts';
import { resolveSoftDeleteColumn } from './queryWhere.ts';
import { keyWhere } from './tablePorts.ts';
import {
	createRow,
	forceDeleteRowById,
	incrementRowById,
	insertRows,
	restoreRowById,
	softDeleteReturning,
	updateRowById,
} from './tableWrites.ts';
import type { MutationValues, UpdateValues } from './types.ts';

/**
 * Re-attaches the row type to a dehydrated attribute record at the table write boundary.
 * Dehydration (the casts) is typed as the erased
 * `LoadedAttributes` because casts change value types, while table writes take the row's
 * `MutationValues`. Every insert and update the model layer issues passes through here.
 */
function writePayload<TEntity extends object>(
	values: LoadedAttributes,
	casts: ModelCasts,
): MutationValues<TEntity> {
	for (const [key, cast] of Object.entries(casts)) {
		const value = values[key];

		if (cast === 'json' && (typeof value === 'boolean' || typeof value === 'number')) {
			values[key] = new JsonScalarParameter(value);
		}
	}

	return values as MutationValues<TEntity>;
}

type ModelTransaction = Extract<Session, { requestRollback(): void }>;

function modelColumns<R extends object>(
	columns: readonly (keyof R & string)[],
	values: Partial<R>,
): LoadedAttributes {
	return Object.fromEntries(columns.map((column) => [column, values[column]]));
}

/** Hold the authorized persisted row until the conditional action finishes. */
async function withLockedModel<R extends object, K extends keyof R & string, V>(
	entity: Model<R, K>,
	work: (model: Model<R, K>, database: ModelTransaction, latest?: R) => Promise<V>,
	conflict: () => Error,
): Promise<V> {
	followModel(entity);
	const facade = recordMapper(entity);

	const { session, table } = facade.binding;

	const { attributes, original, exists } = inspectModelState(entity);

	const primaryKey = original[table.primaryKey];

	if (
		!exists ||
		primaryKey == null ||
		!Object.is(attributes[table.primaryKey], primaryKey) ||
		!table.columns.every((column) => Object.hasOwn(original, column))
	) {
		throw conflict();
	}

	const snapshot = modelColumns(table.columns, original);

	const lock = async (tx: ModelTransaction, model: Model<R, K>) => {
		const lockedFacade = recordMapper(model);

		const query = lockedFacade
			.tableQuery()
			.withOptions({ where: keyWhere<R>({ [table.primaryKey]: primaryKey }) })
			.lockForUpdate({ of: [table.name] });

		const deletedAt = resolveSoftDeleteColumn(table);

		if (deletedAt && snapshot[deletedAt] != null) {
			query.withTrashed();
		}

		const row = await query.first();

		const current = row && lockedFacade.hydrateAttributes(row);

		if (!current) {
			throw conflict();
		}

		const currentValues = modelColumns(table.columns, current);

		const changed = Object.keys(changedAttributes(currentValues, snapshot)).length > 0;

		return work(model, tx, changed ? current : undefined);
	};

	if ('requestRollback' in session) {
		return lock(session, entity);
	}

	return session.transaction((tx) => lock(tx, facade.on(tx).bind(entity)));
}

function isLockedModel<T extends object, K extends keyof T & string>(
	locked: Model<T, K>,
	resolved: Model<T, K>,
	latest: T,
): boolean {
	const expected = recordMapper(locked).binding;

	const { primaryKey, columns } = expected.table;

	const current = inspectModelState(resolved);

	const stored = modelColumns(columns, latest);

	return (
		recordMapper(resolved).binding === expected &&
		current.exists &&
		Object.is(inspectModelState(locked).original[primaryKey], current.original[primaryKey]) &&
		columns.every(
			(column) =>
				Object.hasOwn(current.original, column) && Object.hasOwn(current.attributes, column),
		) &&
		Object.keys(changedAttributes(modelColumns(columns, current.original), stored)).length === 0 &&
		Object.keys(changedAttributes(modelColumns(columns, current.attributes), stored)).length === 0
	);
}

/** Why an update changed no row: the row is gone, or it is an account, which the scope only reads. */
function unchangedRow<R extends object, K extends keyof R & string>(
	binding: ModelBinding<R, K>,
	model: string,
	id: R[K],
): Error {
	return accountRefusal(binding, 'update') ?? new RecordNotFoundError({ model, id: String(id) });
}

async function deleteRow<R extends object, K extends keyof R & string>(
	binding: ModelBinding<R, K>,
	id: R[K],
): Promise<boolean> {
	const deleted = await forceDeleteRowById(binding, id);

	const refusal = deleted ? undefined : accountRefusal(binding, 'delete');

	if (refusal) {
		throw refusal;
	}

	return deleted;
}

/**
 * Observer-wrapped insert/update of one model; the caller has already snapshotted its state. Null
 * when the update changed no row.
 */
async function saveModel<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
>(
	entity: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	targetId: TEntity[PrimaryKey],
	touch = false,
): Promise<Self | null> {
	const ports = getBindingPorts(port.binding);

	ports.assertMutation(port.exists() ? 'updated' : 'created');
	const observed = ports.observers.length > 0;

	const ModelClass = recordMapper(entity);

	const timestamps = ModelClass.$timestamps ?? true;

	const table = port.binding.table;

	const updating = entity.$exists;

	if (observed && (await runObservers(entity, 'saving')) === false) {
		return entity;
	}

	if (observed && (await runObservers(entity, updating ? 'updating' : 'creating')) === false) {
		return entity;
	}

	if (updating) {
		const dirty = changedAttributes(port.attributes(), port.original());

		if (!touch && Object.keys(dirty).length === 0) {
			if (observed) {
				await runObservers(entity, 'saved');
			}

			return entity;
		}

		const changes: UpdateValues<TEntity, PrimaryKey> = writePayload<TEntity>(
			applyTimestampsOnUpdate(
				table.columns,
				await ModelClass.dehydrateAttributes(dirty),
				timestamps,
			),
			ModelClass.$casts,
		);

		const record = await updateRowById(
			port.binding,
			targetId,
			changes,
			touch ? ModelClass.tableQuery().getOptions() : undefined,
		);

		if (!record) {
			return null;
		}

		port.accept(record, Object.keys(changes));

		if (observed) {
			await runObservers(entity, 'updated');
			await runObservers(entity, 'saved');
		}

		return entity;
	}

	const attributes: Partial<TEntity> = port.attributes();

	const withTimestamps = applyTimestampsOnCreate(
		table.columns,
		attributes,
		timestamps,
		port.original(),
	);

	const payload = writePayload<TEntity>(
		await ModelClass.dehydrateAttributes(withTimestamps),
		ModelClass.$casts,
	);

	const record = await createRow(port.binding, payload);

	port.accept(record);

	if (observed) {
		await runObservers(entity, 'created');
		await runObservers(entity, 'saved');
	}

	return entity;
}

/** Observer-wrapped soft or hard delete, chosen by the table's soft-delete column. */
async function deleteModel<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	entity: Model<TEntity, PrimaryKey>,
	port: ModelPort<TEntity, PrimaryKey>,
	targetId: TEntity[PrimaryKey],
): Promise<boolean> {
	const softDelete = resolveSoftDeleteColumn(port.binding.table);

	getBindingPorts(port.binding).assertMutation(softDelete ? 'deleted' : 'force-deleted');

	if ((await runObservers(entity, 'deleting')) === false) {
		return false;
	}

	if (softDelete) {
		const row = await softDeleteReturning(port.binding, targetId);

		if (!row) {
			return false;
		}

		const key = port.binding.table.columns.find((column) => column === softDelete);

		if (key) {
			acceptRelationRecord(entity, row, key);
		}
	} else {
		if (!(await deleteRow(port.binding, targetId))) {
			return false;
		}

		port.markDeleted();
	}

	await runObservers(entity, 'deleted');

	return true;
}

async function forceDeleteModel<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	entity: Model<TEntity, PrimaryKey>,
	port: ModelPort<TEntity, PrimaryKey>,
	targetId: TEntity[PrimaryKey],
): Promise<boolean> {
	getBindingPorts(port.binding).assertMutation('force-deleted');

	if ((await runObservers(entity, 'forceDeleting')) === false) {
		return false;
	}

	const deleted = await deleteRow(port.binding, targetId);

	if (deleted) {
		port.markDeleted();
		await runObservers(entity, 'forceDeleted');
	}

	return deleted;
}

async function restoreModel<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
>(
	entity: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	targetId: TEntity[PrimaryKey],
): Promise<Self | null> {
	getBindingPorts(port.binding).assertMutation('restored');

	if ((await runObservers(entity, 'restoring')) === false) {
		return null;
	}

	const record = await restoreRowById(port.binding, targetId);

	if (!record) {
		return null;
	}

	port.accept(record, [resolveSoftDeleteColumn(port.binding.table) ?? 'deleted_at']);
	await runObservers(entity, 'restored');

	return entity;
}

/** Facade-level create: mass assignment, casts, timestamps and observers around one insert. */
function createOwnedModel<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	facade: ModelMapper<R, K, M>,
	values: Partial<R>,
	forced: Partial<R>,
	recoverable = false,
): Promise<M> {
	const ports = getBindingPorts(facade.binding);

	return takeInput(
		() => {
			ports.assertActive();
			ports.assertMutation('created');
			assertWriteData(values);
			assertWriteData(forced);

			return {
				given: assignableValues(facade, snapshotAttributes(values)),
				forcedValues: snapshotAttributes(forced),
				pending: facade.newRecord({}),
			};
		},
		({ given, forcedValues, pending }) =>
			ports.mutate(pending, async () => {
				// An undefined forced value wins over the given one, and is then not given at all.
				const assignable = assignedValues({ ...given, ...forcedValues });

				const payload = await facade.dehydrateAttributes(assignable);

				pending.mergeAttributes(facade.hydrateAttributes(payload) as Partial<R>);
				const beforeObservers = snapshotAttributes(pending.toObject());

				if (
					(await runObservers(pending, 'saving')) === false ||
					(await runObservers(pending, 'creating')) === false
				) {
					throw new Error(`${facade.name}.create() was cancelled by an observer.`);
				}

				const edits = changedAttributes(pending.toObject(), beforeObservers);

				const forcedKeys = new Set(Object.keys(forcedValues));

				for (const key of forcedKeys) {
					delete edits[key];
				}

				let finalPayload = payload;

				if (Object.keys(edits).length) {
					const changed = await facade.dehydrateAttributes(edits);

					finalPayload = {
						...payload,
						...Object.fromEntries(Object.entries(changed).filter(([key]) => !forcedKeys.has(key))),
					};
				}

				const session = facade.binding.session;

				const stamped = applyTimestampsOnCreate(
					facade.binding.table.columns,
					finalPayload,
					facade.$timestamps,
				);

				const times = changedAttributes(stamped, finalPayload);

				const insert = writePayload<R>(
					{ ...stamped, ...(await facade.dehydrateAttributes(times)) },
					facade.$casts,
				);

				// A failed INSERT must leave an explicit PostgreSQL transaction usable for race lookup.
				const record =
					recoverable && 'requestRollback' in session
						? await session.transaction((tx) => createRow(ports.onSession(tx), insert))
						: await createRow(facade.binding, insert);

				acceptModelRecord<R, K>(pending, record);
				await runObservers(pending, 'created');
				await runObservers(pending, 'saved');

				return pending;
			}),
	);
}

/** Set-based inserts retain model casts and timestamps, without constructing observed models. */
function insertOwnedModels<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	facade: ModelMapper<R, K, M>,
	values: readonly Partial<R>[],
): Promise<number> {
	return takeInput(
		() => {
			getBindingPorts(facade.binding).assertActive();

			return snapshotQueryPlan(values.map((row) => assignableValues(facade, row)));
		},
		(captured) =>
			facade.binding.run(async () => {
				if (captured.length) {
					getBindingPorts(facade.binding).assertMutation('created', 'bulk');
				}

				const rows: MutationValues<R>[] = [];

				for (const attributes of captured) {
					const stamped = applyTimestampsOnCreate(
						facade.binding.table.columns,
						attributes,
						facade.$timestamps,
					);

					rows.push(writePayload<R>(await facade.dehydrateAttributes(stamped), facade.$casts));
				}

				const affected = await insertRows(facade.binding, rows);

				await getBindingPorts(facade.binding).publishBulk('created', affected);

				return affected;
			}),
	);
}

async function prepareModelUpdate<R extends object, K extends keyof R & string>(
	facade: ModelMapper<R, K, Model<R, K>>,
	assignable: LoadedAttributes,
): Promise<UpdateValues<R, K>> {
	getBindingPorts(facade.binding).assertMutation('updated', 'bulk');

	if (Object.keys(assignable).length === 0) {
		throw new Error('Conditional updates require at least one assignable value.');
	}

	const changes = applyTimestampsOnUpdate(
		facade.binding.table.columns,
		await facade.dehydrateAttributes(assignable),
		facade.$timestamps,
	);

	return writePayload<R>(changes, facade.$casts);
}

function replicateModel<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	entity: Model<TEntity, PrimaryKey>,
	values: TEntity,
	hidden: ReadonlySet<string>,
	except: readonly string[],
) {
	const facade = recordMapper(entity);

	const table = facade.binding.table;

	const omit = new Set([
		table.primaryKey,
		'created_at',
		'updated_at',
		'workspace_id',
		resolveSoftDeleteColumn(table),
		...(facade.$hidden ?? []),
		...hidden,
		...except,
	]);

	const attributes: Partial<TEntity> = Object.create(null);

	for (const column of table.columns) {
		if (
			!omit.has(column) &&
			(!facade.$visible || facade.$visible.includes(column)) &&
			facade.$casts[column] !== 'hashed' &&
			// A model that declares neither list is refused by fill().
			(!declaresAssignment(facade) || isMassAssignable(facade, column)) &&
			Object.hasOwn(values, column)
		) {
			attributes[column] = values[column];
		}
	}

	return facade.newRecord({}).fill(snapshotAttributes(attributes));
}

function persistedModelKey<R extends object, K extends keyof R & string>(
	port: ModelPort<R, K>,
): R[K] {
	const id = port.original()[port.binding.table.primaryKey];

	if (!port.exists() || id === undefined || id === null) {
		throw new Error('This operation requires a persisted model with a primary key.');
	}

	return id;
}

async function refreshModel<R extends object, K extends keyof R & string, Self extends Model<R, K>>(
	entity: Self,
	port: ModelPort<R, K>,
): Promise<Self> {
	const id = persistedModelKey(port);

	const facade = recordMapper(entity);

	const record = await facade
		.tableQuery()
		.withOptions({ where: keyWhere<R>({ [port.binding.table.primaryKey]: id }) })
		.first();

	if (!record) {
		throw new RecordNotFoundError({
			model: facade.name,
			id: String(id),
		});
	}

	port.accept(record);

	return entity;
}

/** Increment the stored value atomically and retain ordinary single-model update observers. */
async function incrementModel<
	R extends object,
	K extends keyof R & string,
	Self extends Model<R, K>,
>(entity: Self, port: ModelPort<R, K>, column: keyof R & string, amount: number): Promise<Self> {
	const id = persistedModelKey(port);

	const facade = recordMapper(entity);

	const ports = getBindingPorts(port.binding);

	const table = port.binding.table;

	ports.assertMutation('updated');

	if (column === table.primaryKey || !table.columns.includes(column) || !Number.isFinite(amount)) {
		throw new Error('Increment requires a declared non-primary-key column and a finite amount.');
	}

	if (
		(await runObservers(entity, 'saving')) === false ||
		(await runObservers(entity, 'updating')) === false
	) {
		return entity;
	}

	const changes = changedAttributes(port.attributes(), port.original());

	delete changes[column];
	delete changes[table.primaryKey];

	const extras: UpdateValues<R, K> = writePayload<R>(
		applyTimestampsOnUpdate(
			table.columns,
			await facade.dehydrateAttributes(changes),
			facade.$timestamps,
		),
		facade.$casts,
	);

	const scope = facade.tableQuery().getOptions();

	const record = await ports.mutation('updated', async (binding) => {
		const record = await incrementRowById(binding, id, column, amount, extras, scope);

		if (!record) {
			throw unchangedRow(port.binding, facade.name, id);
		}

		await getBindingPorts(binding).publish('updated', record);

		return record;
	});

	port.accept(record, [column, ...Object.keys(extras)]);
	await runObservers(entity, 'updated');
	await runObservers(entity, 'saved');

	return entity;
}

export {
	replicateModel,
	persistedModelKey,
	createOwnedModel,
	deleteModel,
	forceDeleteModel,
	incrementModel,
	insertOwnedModels,
	isLockedModel,
	prepareModelUpdate,
	refreshModel,
	restoreModel,
	saveModel,
	unchangedRow,
	withLockedModel,
};
