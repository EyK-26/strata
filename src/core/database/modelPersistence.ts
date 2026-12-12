import { getBindingPorts } from '#strata-orm-internal';

import type { Model } from './model.ts';
import { acceptModelRecord, type ModelPort } from './modelAccess.ts';
import {
	applyTimestampsOnCreate,
	applyTimestampsOnUpdate,
	changedAttributes,
	filterMassAssignable,
	type LoadedAttributes,
	type ModelCasts,
	snapshotAttributes,
} from './modelAttributes.ts';
import { type BoundModelFacade, modelFacade } from './modelFacade.ts';
import { runObservers } from './modelObservers.ts';
import { resolveSoftDeleteColumn } from './query.ts';
import { JsonScalarParameter } from './querySql.ts';
import type { MutationValues, UpdateValues } from './types.ts';

/**
 * Re-attaches the row type to a dehydrated attribute record at the repository write boundary.
 * Dehydration (casts plus the definition's dehydrate hook) is typed as the erased
 * `LoadedAttributes` because casts change value types, while repository writes take the row's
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

/** Observer-wrapped insert/update of one model; the caller has already snapshotted its state. */
async function saveModel<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Self extends Model<TEntity, PrimaryKey>,
>(
	entity: Self,
	port: ModelPort<TEntity, PrimaryKey>,
	targetId: TEntity[PrimaryKey],
): Promise<Self> {
	getBindingPorts(port.binding).assertMutation(port.exists() ? 'updated' : 'created');
	const ModelClass = modelFacade(entity);

	const timestamps = ModelClass.$timestamps ?? true;

	const table = port.repository().getTable();

	const updating = entity.$exists;

	if ((await runObservers(entity, 'saving')) === false) {
		return entity;
	}

	if ((await runObservers(entity, updating ? 'updating' : 'creating')) === false) {
		return entity;
	}

	if (updating) {
		const dirty = changedAttributes(port.attributes(), port.original());

		if (Object.keys(dirty).length === 0) {
			await runObservers(entity, 'saved');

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

		const record = await port.repository().updateByIdOrThrow(targetId, changes);

		port.accept(record);
		await runObservers(entity, 'updated');
		await runObservers(entity, 'saved');

		return entity;
	}

	const attributes: Partial<TEntity> = port.attributes();

	const withTimestamps = applyTimestampsOnCreate(table.columns, attributes, timestamps);

	const payload = writePayload<TEntity>(
		await ModelClass.dehydrateAttributes(withTimestamps),
		ModelClass.$casts,
	);

	const record = await port.repository().create(payload);

	port.accept(record);
	await runObservers(entity, 'created');
	await runObservers(entity, 'saved');

	return entity;
}

/** Observer-wrapped soft or hard delete, chosen by the table's soft-delete column. */
async function deleteModel<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	entity: Model<TEntity, PrimaryKey>,
	port: ModelPort<TEntity, PrimaryKey>,
	targetId: TEntity[PrimaryKey],
): Promise<boolean> {
	const softDelete = Boolean(resolveSoftDeleteColumn(port.binding.table));

	getBindingPorts(port.binding).assertMutation(softDelete ? 'deleted' : 'force-deleted');

	if ((await runObservers(entity, 'deleting')) === false) {
		return false;
	}

	const deleted = softDelete
		? await port.repository().deleteById(targetId)
		: await port.repository().forceDeleteById(targetId);

	if (deleted) {
		await runObservers(entity, 'deleted');
	}

	return deleted;
}

async function forceDeleteModel<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	port: ModelPort<TEntity, PrimaryKey>,
	targetId: TEntity[PrimaryKey],
): Promise<boolean> {
	getBindingPorts(port.binding).assertMutation('force-deleted');

	return await port.repository().forceDeleteById(targetId);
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
	const record = await port.repository().restoreById(targetId);

	if (!record) {
		return null;
	}

	port.accept(record);

	return entity;
}

/** Facade-level create: mass assignment, casts, timestamps and observers around one insert. */
function createOwnedModel<R extends object, K extends keyof R & string, M extends Model<R, K>>(
	facade: BoundModelFacade<R, K, M>,
	values: Partial<R>,
	forced: Partial<R>,
	recoverable = false,
): Promise<M> {
	const ports = getBindingPorts(facade.binding);

	ports.assertActive();
	ports.assertMutation('created');
	const attributes = snapshotAttributes(values);

	const forcedValues = snapshotAttributes(forced);

	const pending = facade.newRecord({});

	return ports.mutate(pending, async () => {
		const table = facade.binding.table;

		const assignable = {
			...filterMassAssignable(facade.$fillable, facade.$guarded, attributes),
			...forcedValues,
		};

		const payload = await facade.dehydrateAttributes(
			applyTimestampsOnCreate(table.columns, assignable, facade.$timestamps),
		);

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

		const insert = writePayload<R>(finalPayload, facade.$casts);

		// A failed INSERT must leave an explicit PostgreSQL transaction usable for race lookup.
		const record =
			recoverable && 'requestRollback' in session
				? await session.transaction((tx) => tx.repository(ports.definition).create(insert))
				: await facade.binding.repository.create(insert);

		acceptModelRecord<R, K>(pending, record);
		await runObservers(pending, 'created');
		await runObservers(pending, 'saved');

		return pending;
	});
}

export { createOwnedModel, deleteModel, forceDeleteModel, restoreModel, saveModel };
