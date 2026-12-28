import { accountRefusal } from './accountRefusal.ts';
import type { TableBinding } from './definitions.ts';
import type { SqlStatement } from './driverPorts.ts';
import { isRowSecurityRefusal, withDatabaseErrorHandling } from './errors';
import { getBindingPorts } from './ormInternal';
import { assertDeclaredColumns } from './queryClauses.ts';
import { assertWriteData } from './queryExpression.ts';
import { resolveSoftDeleteColumn } from './queryWhere.ts';
import {
	buildConditionalWriteQuery,
	buildDeleteByIdQuery,
	buildIncrementQuery,
	buildInsertManyQueries,
	buildInsertQuery,
	buildRestoreByIdQuery,
	buildSoftDeleteByIdQuery,
	buildUpdateQuery,
	buildUpsertQuery,
	insertedRowCount,
} from './queryWrite.ts';
import { openStored, sealWrite } from './tablePorts.ts';
import type { MutationValues, QueryOptions, UpdateValues } from './types.ts';

/**
 * Row writes: upsert, increments, create, set-based and by-id updates, soft/force
 * deletes and restores. Rows are read back via RETURNING.
 */

type DeletedRow = { deleted_id: string | number };

/** Runs one INSERT. A workspace may insert no account, and its refusal says what creates one. */
async function insert<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	Row = TEntity,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	statement: SqlStatement,
	session: Pick<TableBinding<TEntity, PrimaryKey>['session'], 'execute'> = binding.session,
): Promise<readonly Row[]> {
	try {
		return await session.execute<Row>(statement);
	} catch (error) {
		throw (isRowSecurityRefusal(error) && accountRefusal(binding, 'create')) || error;
	}
}

export async function upsertRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
	conflictColumns: readonly (keyof TEntity & string)[],
	updateColumns: readonly (keyof TEntity & string)[] | undefined,
): Promise<TEntity | null> {
	assertDeclaredColumns(binding.table, values, 'Upsert values');

	const transformed = sealWrite(binding, values);

	const cipher = binding.table.cipher;

	// The stored value conflicts by its lookup, which an update also keeps in step.
	const lookupOf = (column: keyof TEntity & string) => {
		const lookup = cipher?.columns.get(column)?.lookup;

		return binding.table.columns.filter((name) => name === lookup);
	};

	if (cipher) {
		for (const column of conflictColumns) {
			if (lookupOf(column).length === 0) {
				cipher.refuse(column, 'upsert on');
			}
		}

		conflictColumns = conflictColumns.map((column) => lookupOf(column)[0] ?? column);

		updateColumns &&= updateColumns.flatMap((column) => [column, ...lookupOf(column)]);
	}

	const statement = buildUpsertQuery(binding.table, transformed, conflictColumns, updateColumns);

	return await withDatabaseErrorHandling(async () => {
		const [record] = await binding.session.execute<TEntity>(statement);

		return record === undefined ? null : openStored(binding, record);
	});
}

export async function incrementRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	column: keyof TEntity & string,
	amount: number,
	extra: UpdateValues<TEntity, PrimaryKey>,
	scope?: QueryOptions<TEntity>,
): Promise<TEntity | null> {
	assertDeclaredColumns(binding.table, extra, 'Increment values');
	assertWriteData(extra);
	binding.table.cipher?.refuse(column, 'increment');
	extra = binding.table.cipher?.seal(extra) ?? extra;

	return await withDatabaseErrorHandling(async () => {
		const statement = buildIncrementQuery(binding.table, id, column, amount, extra, scope);

		const [record] = await binding.session.execute<TEntity>(statement);

		return record === undefined ? null : openStored(binding, record);
	});
}

export async function createRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
): Promise<TEntity> {
	getBindingPorts(binding).assertMutation('created');
	assertDeclaredColumns(binding.table, values, 'Create values');
	values = sealWrite(binding, values);

	return await getBindingPorts(binding).mutation('created', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildInsertQuery(binding.table, values);

			const [record] = await insert(mutating, statement);

			if (!record) {
				throw new Error(`Insert into ${binding.table.name} did not return a record.`);
			}

			const entity = openStored(mutating, record);

			await getBindingPorts(mutating).publish('created', entity);

			return entity;
		}),
	);
}

/** Transform payloads before inserting an atomic batch. */
export async function insertRows<R extends object, K extends keyof R & string>(
	binding: TableBinding<R, K>,
	rows: readonly MutationValues<R>[],
): Promise<number> {
	if (!rows.length) {
		return 0;
	}

	const { table, session } = binding;

	for (const row of rows) {
		assertDeclaredColumns(table, row, 'insertMany values');
	}

	rows = rows.map((row) => sealWrite(binding, row));

	return withDatabaseErrorHandling(() =>
		session.transaction(async (tx) => {
			let inserted = 0;

			for (const statement of buildInsertManyQueries(table, rows)) {
				const [result] = await insert<R, K, { count: number }>(binding, statement, tx);

				inserted += insertedRowCount(result);
			}

			return inserted;
		}),
	);
}

function sealChanges<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	operation: 'updateWhere' | 'updateById',
	changes: UpdateValues<TEntity, PrimaryKey>,
) {
	assertDeclaredColumns(binding.table, changes, `${operation} values`);

	// Every key of UpdateValues belongs to TEntity, but TypeScript cannot relate
	// generic Partial<Omit<TEntity, PrimaryKey>> to Partial<TEntity>.
	return sealWrite(binding, changes as Partial<TEntity>);
}

export async function executeConditionalWrite<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	operation: 'update' | 'delete',
	changes: UpdateValues<TEntity, PrimaryKey>,
	options: QueryOptions<TEntity>,
): Promise<number> {
	const statement = buildConditionalWriteQuery(
		binding.table,
		operation,
		operation === 'update' ? sealChanges(binding, 'updateWhere', changes) : changes,
		options,
	);

	return withDatabaseErrorHandling(async () => (await binding.session.execute(statement)).length);
}

export async function updateRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	changes: UpdateValues<TEntity, PrimaryKey>,
	scope?: QueryOptions<TEntity>,
): Promise<TEntity | null> {
	getBindingPorts(binding).assertMutation('updated');
	changes = sealChanges(binding, 'updateById', changes);

	return await getBindingPorts(binding).mutation('updated', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildUpdateQuery(binding.table, id, changes, scope);

			const [record] = await mutating.session.execute<TEntity>(statement);

			const entity = record === undefined ? null : openStored(mutating, record);

			if (entity) {
				await getBindingPorts(mutating).publish('updated', entity);
			}

			return entity;
		}),
	);
}

export async function deleteRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(binding: TableBinding<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<boolean> {
	if (resolveSoftDeleteColumn(binding.table)) {
		return (await softDeleteReturning(binding, id)) !== null;
	}

	return forceDeleteRowById(binding, id);
}

export async function softDeleteReturning<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(binding: TableBinding<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<TEntity | null> {
	getBindingPorts(binding).assertMutation('deleted');

	return await getBindingPorts(binding).mutation('deleted', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildSoftDeleteByIdQuery(binding.table, id, new Date());

			const [record] = await mutating.session.execute<TEntity>(statement);

			if (!record) {
				return null;
			}

			const deleted = openStored(mutating, record);

			await getBindingPorts(mutating).publish('deleted', deleted);

			return deleted;
		}),
	);
}

export async function forceDeleteRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(binding: TableBinding<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<boolean> {
	getBindingPorts(binding).assertMutation('force-deleted');

	return await getBindingPorts(binding).mutation('force-deleted', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildDeleteByIdQuery(binding.table, id);

			const [row] = await mutating.session.execute<DeletedRow>(statement);

			if (!row) {
				return false;
			}

			await getBindingPorts(mutating).publish('force-deleted', { id });

			return true;
		}),
	);
}

export async function restoreRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(binding: TableBinding<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<TEntity | null> {
	getBindingPorts(binding).assertMutation('restored');

	return await getBindingPorts(binding).mutation('restored', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildRestoreByIdQuery(binding.table, id);

			const [record] = await mutating.session.execute<TEntity>(statement);

			if (!record) {
				return null;
			}

			const entity = openStored(mutating, record);

			await getBindingPorts(mutating).publish('restored', entity);

			return entity;
		}),
	);
}
