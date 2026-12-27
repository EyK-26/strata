import { isDeepStrictEqual } from 'node:util';

import type { TableBinding } from './definitions.ts';
import { RecordNotFoundError, withDatabaseErrorHandling } from './errors';
import { getBindingPorts } from './ormInternal';
import {
	buildConditionalWriteQuery,
	buildDeleteByIdQuery,
	buildIncrementQuery,
	buildInsertQuery,
	buildRestoreByIdQuery,
	buildSoftDeleteByIdQuery,
	buildUpdateQuery,
	buildUpsertQuery,
	resolveSoftDeleteColumn,
} from './query.ts';
import { assertDeclaredColumns } from './queryClauses.ts';
import { assertWriteData } from './queryExpression.ts';
import { buildInsertManyQueries, insertedRowCount } from './queryWrite.ts';
import { type ErrorFactory, hydrateRow, transformWrite } from './tablePorts.ts';
import type { MutationValues, QueryOptions, UpdateValues } from './types.ts';

/**
 * Row writes: upsert, increments, create, set-based and by-id updates, soft/force
 * deletes and restores. Rows are read back via RETURNING.
 */

type DeletedRow = { deleted_id: string | number };

export async function upsertRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
	conflictColumns: readonly (keyof TEntity & string)[],
	updateColumns: readonly (keyof TEntity & string)[] | undefined,
	insertOnlyColumns: readonly (keyof TEntity & string)[] = [],
): Promise<TEntity | null> {
	const declared = new Set<string>(binding.table.columns);

	assertDeclaredColumns(binding.table, values, 'Upsert values');

	for (const column of insertOnlyColumns) {
		if (!declared.has(column)) {
			throw new TypeError(
				`Upsert insertOnlyColumns includes undeclared column ${column} on ${binding.table.name}.`,
			);
		}

		if (
			!updateColumns ||
			updateColumns.includes(column) ||
			!Object.hasOwn(values, column) ||
			values[column] === undefined
		) {
			throw new TypeError(
				`Upsert insertOnlyColumns requires a supplied value excluded from explicit updateColumns: ${column}.`,
			);
		}
	}

	const transformed = await transformWrite(binding, 'upsert', values);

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

	for (const column of Reflect.ownKeys(transformed)) {
		if (typeof column !== 'string' || !declared.has(column)) {
			throw new TypeError(
				`transformWrite returned undeclared upsert column ${String(column)} on ${binding.table.name}.`,
			);
		}
	}

	const statement = buildUpsertQuery(
		binding.dialect,
		binding.table,
		transformed,
		conflictColumns,
		updateColumns,
	);

	// Preserve the caller's column allowlist while keeping derived fields in sync.
	// An empty list means ON CONFLICT DO NOTHING for the entire row.
	if (updateColumns?.length) {
		for (const column of binding.table.columns) {
			if (
				!conflictColumns.includes(column) &&
				!updateColumns.includes(column) &&
				!insertOnlyColumns.includes(column) &&
				Object.hasOwn(transformed, column) &&
				transformed[column] !== undefined &&
				(!Object.hasOwn(values, column) ||
					(!cipher?.columns.has(column) && !isDeepStrictEqual(values[column], transformed[column])))
			) {
				throw new TypeError(
					`transformWrite added or changed ${column} in the upsert. Include it in updateColumns or omit the list.`,
				);
			}
		}
	}

	return await withDatabaseErrorHandling(async () => {
		const [record] = await binding.session.execute<TEntity>(statement);

		return record === undefined ? null : hydrateRow(binding, record);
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
	if (getBindingPorts(binding).hooks?.transformWrite) {
		throw new TypeError(
			'SQL increments and decrements cannot apply transformWrite. Lock the row and use updateById instead.',
		);
	}

	const dialect = binding.dialect;

	assertDeclaredColumns(binding.table, extra, 'Increment values');
	assertWriteData(extra);
	binding.table.cipher?.refuse(column, 'increment');
	extra = binding.table.cipher?.seal(extra) ?? extra;

	return await withDatabaseErrorHandling(async () => {
		const statement = buildIncrementQuery(dialect, binding.table, id, column, amount, extra, scope);

		const [record] = await binding.session.execute<TEntity>(statement);

		return record === undefined ? null : hydrateRow(binding, record);
	});
}

export async function createRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
): Promise<TEntity> {
	const dialect = binding.dialect;

	getBindingPorts(binding).assertMutation('created');
	assertDeclaredColumns(binding.table, values, 'Create values');
	values = await transformWrite(binding, 'create', values);

	return await getBindingPorts(binding).mutation('created', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildInsertQuery(dialect, binding.table, values);

			const [record] = await mutating.session.execute<TEntity>(statement);

			if (!record) {
				throw new Error(`Insert into ${binding.table.name} did not return a record.`);
			}

			const entity = hydrateRow(mutating, record);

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

	const { dialect, table, session } = binding;

	const hasTransform = Boolean(
		getBindingPorts(binding).hooks?.transformWrite || binding.table.cipher,
	);

	for (const row of rows) {
		assertDeclaredColumns(table, row, 'insertMany values');

		if (!hasTransform) {
			assertWriteData(row);
		}
	}

	if (hasTransform) {
		const transformed: MutationValues<R>[] = [];

		for (const row of rows) {
			transformed.push(await transformWrite(binding, 'insertMany', row));
		}

		rows = transformed;
	}

	return withDatabaseErrorHandling(() =>
		session.transaction(async (tx) => {
			let inserted = 0;

			for (const statement of buildInsertManyQueries(dialect, table, rows)) {
				const [result] = await tx.execute<{ count: number }>(statement);

				inserted += insertedRowCount(result);
			}

			return inserted;
		}),
	);
}

export async function updateRowsWhereReturning<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	K extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	changes: UpdateValues<TEntity, PrimaryKey>,
	columns: readonly K[],
	options: QueryOptions<TEntity>,
): Promise<Pick<TEntity, K>[]> {
	const dialect = binding.dialect;

	const statement = buildConditionalWriteQuery(
		dialect,
		binding.table,
		'update',
		await transformChanges(binding, 'updateWhereReturning', changes),
		options,
		columns,
	);

	return withDatabaseErrorHandling(async () => {
		const rows = [...(await binding.session.execute<Pick<TEntity, K>>(statement))];

		const cipher = binding.table.cipher;

		return cipher ? rows.map((row) => cipher.open(row)) : rows;
	});
}

function transformChanges<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	binding: TableBinding<TEntity, PrimaryKey>,
	operation: 'updateWhere' | 'updateWhereReturning' | 'updateById',
	changes: UpdateValues<TEntity, PrimaryKey>,
) {
	assertDeclaredColumns(binding.table, changes, `${operation} values`);

	// Every key of UpdateValues belongs to TEntity, but TypeScript cannot relate
	// generic Partial<Omit<TEntity, PrimaryKey>> to Partial<TEntity>.
	return transformWrite(binding, operation, changes as Partial<TEntity>);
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
	const dialect = binding.dialect;

	const statement = buildConditionalWriteQuery(
		dialect,
		binding.table,
		operation,
		operation === 'update' ? await transformChanges(binding, 'updateWhere', changes) : changes,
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
	const dialect = binding.dialect;

	getBindingPorts(binding).assertMutation('updated');
	changes = await transformChanges(binding, 'updateById', changes);

	return await getBindingPorts(binding).mutation('updated', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildUpdateQuery(dialect, binding.table, id, changes, scope);

			const [record] = await mutating.session.execute<TEntity>(statement);

			const entity = record === undefined ? null : hydrateRow(mutating, record);

			if (entity) {
				await getBindingPorts(mutating).publish('updated', entity);
			}

			return entity;
		}),
	);
}

export async function updateRowByIdOrThrow<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	binding: TableBinding<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	changes: UpdateValues<TEntity, PrimaryKey>,
	errorFactory: ErrorFactory<TEntity[PrimaryKey]> | undefined,
	scope?: QueryOptions<TEntity>,
): Promise<TEntity> {
	const record = await updateRowById(binding, id, changes, scope);

	if (record) {
		return record;
	}

	throw (
		errorFactory?.(id) ??
		new RecordNotFoundError({
			model: binding.table.name,
			id: String(id),
		})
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
	const dialect = binding.dialect;

	getBindingPorts(binding).assertMutation('deleted');

	return await getBindingPorts(binding).mutation('deleted', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildSoftDeleteByIdQuery(dialect, binding.table, id, new Date());

			const [record] = await mutating.session.execute<TEntity>(statement);

			if (!record) {
				return null;
			}

			const deleted = hydrateRow(mutating, record);

			await getBindingPorts(mutating).publish('deleted', deleted);

			return deleted;
		}),
	);
}

export async function forceDeleteRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(binding: TableBinding<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<boolean> {
	const dialect = binding.dialect;

	getBindingPorts(binding).assertMutation('force-deleted');

	return await getBindingPorts(binding).mutation('force-deleted', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildDeleteByIdQuery(dialect, binding.table, id);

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
	const dialect = binding.dialect;

	getBindingPorts(binding).assertMutation('restored');

	return await getBindingPorts(binding).mutation('restored', (mutating) =>
		withDatabaseErrorHandling(async () => {
			const statement = buildRestoreByIdQuery(dialect, binding.table, id);

			const [record] = await mutating.session.execute<TEntity>(statement);

			if (!record) {
				return null;
			}

			const entity = hydrateRow(mutating, record);

			await getBindingPorts(mutating).publish('restored', entity);

			return entity;
		}),
	);
}
