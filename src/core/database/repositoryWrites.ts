import { isDeepStrictEqual } from 'node:util';

import { RecordNotFoundError, withDatabaseErrorHandling } from '@getstrata/core/database/errors';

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
import type { ErrorFactory, RepositoryPorts } from './repositoryPorts.ts';
import type { MutationValues, QueryOptions, UpdateValues } from './types.ts';

/**
 * Row writes: upsert, increments, create, set-based and by-id updates, soft/force
 * deletes and restores. Rows are read back via RETURNING.
 */

type DeletedRow = { deleted_id: string | number };

export async function upsertRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
	conflictColumns: readonly (keyof TEntity & string)[],
	updateColumns: readonly (keyof TEntity & string)[] | undefined,
	insertOnlyColumns: readonly (keyof TEntity & string)[] = [],
): Promise<TEntity | null> {
	const declared = new Set<string>(ports.table.columns);

	assertDeclaredColumns(ports.table, values, 'Upsert values');

	for (const column of insertOnlyColumns) {
		if (!declared.has(column)) {
			throw new TypeError(
				`Upsert insertOnlyColumns includes undeclared column ${column} on ${ports.table.name}.`,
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

	const transformed = await ports.transformWrite('upsert', values);

	for (const column of Reflect.ownKeys(transformed)) {
		if (typeof column !== 'string' || !declared.has(column)) {
			throw new TypeError(
				`transformWrite returned undeclared upsert column ${String(column)} on ${ports.table.name}.`,
			);
		}
	}

	const { text, params } = buildUpsertQuery(
		ports.dialect,
		ports.table,
		transformed,
		conflictColumns,
		updateColumns,
	);

	// Preserve the caller's column allowlist while keeping derived fields in sync.
	// An empty list means ON CONFLICT DO NOTHING for the entire row.
	if (updateColumns?.length) {
		for (const column of ports.table.columns) {
			if (
				!conflictColumns.includes(column) &&
				!updateColumns.includes(column) &&
				!insertOnlyColumns.includes(column) &&
				Object.hasOwn(transformed, column) &&
				transformed[column] !== undefined &&
				(!Object.hasOwn(values, column) || !isDeepStrictEqual(values[column], transformed[column]))
			) {
				throw new TypeError(
					`transformWrite added or changed ${column} in the upsert. Include it in updateColumns or omit the list.`,
				);
			}
		}
	}

	return await withDatabaseErrorHandling(async () => {
		const [record] = await ports.unsafe<TEntity & Record<string, unknown>>(text, params);

		return record === undefined ? null : ports.hydrateRow(record);
	});
}

export async function incrementRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	column: keyof TEntity & string,
	amount: number,
	extra: UpdateValues<TEntity, PrimaryKey>,
	scope?: QueryOptions<TEntity>,
): Promise<TEntity | null> {
	const dialect = ports.dialect;

	assertDeclaredColumns(ports.table, extra, 'Increment values');

	return await withDatabaseErrorHandling(async () => {
		const { text, params } = buildIncrementQuery(
			dialect,
			ports.table,
			id,
			column,
			amount,
			extra,
			scope,
		);

		const [record] = await ports.unsafe<TEntity & Record<string, unknown>>(text, params);

		return record === undefined ? null : ports.hydrateRow(record);
	});
}

export async function createRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
): Promise<TEntity> {
	const dialect = ports.dialect;

	ports.assertMutation('created');
	assertDeclaredColumns(ports.table, values, 'Create values');
	values = await ports.transformWrite('create', values);

	return await ports.mutation('created', (repository) =>
		withDatabaseErrorHandling(async () => {
			const { text, params } = buildInsertQuery(dialect, ports.table, values);

			const [record] = await repository.unsafe<TEntity & Record<string, unknown>>(text, params);

			if (!record) {
				throw new Error(`Insert into ${ports.table.name} did not return a record.`);
			}

			const entity = repository.hydrateRow(record);

			await repository.publish('created', entity);

			return entity;
		}),
	);
}

export async function updateRowsWhereReturning<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
	K extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	changes: UpdateValues<TEntity, PrimaryKey>,
	columns: readonly K[],
	options: QueryOptions<TEntity>,
): Promise<Pick<TEntity, K>[]> {
	const dialect = ports.dialect;

	const { text, params } = buildConditionalWriteQuery(
		dialect,
		ports.table,
		'update',
		await transformChanges(ports, 'updateWhereReturning', changes),
		options,
		columns,
	);

	return withDatabaseErrorHandling(() => ports.unsafe<Pick<TEntity, K>>(text, params));
}

function transformChanges<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	operation: 'updateWhere' | 'updateWhereReturning' | 'updateById',
	changes: UpdateValues<TEntity, PrimaryKey>,
) {
	assertDeclaredColumns(ports.table, changes, `${operation} values`);

	// Every key of UpdateValues belongs to TEntity, but TypeScript cannot relate
	// generic Partial<Omit<TEntity, PrimaryKey>> to Partial<TEntity>.
	return ports.transformWrite(operation, changes as Partial<TEntity>);
}

export async function executeConditionalWrite<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	operation: 'update' | 'delete',
	changes: UpdateValues<TEntity, PrimaryKey>,
	options: QueryOptions<TEntity>,
): Promise<number> {
	const dialect = ports.dialect;

	const { text, params } = buildConditionalWriteQuery(
		dialect,
		ports.table,
		operation,
		operation === 'update' ? await transformChanges(ports, 'updateWhere', changes) : changes,
		options,
	);

	return withDatabaseErrorHandling(async () => (await ports.unsafe(text, params)).length);
}

export async function updateRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	changes: UpdateValues<TEntity, PrimaryKey>,
): Promise<TEntity | null> {
	const dialect = ports.dialect;

	ports.assertMutation('updated');
	changes = await transformChanges(ports, 'updateById', changes);

	return await ports.mutation('updated', (repository) =>
		withDatabaseErrorHandling(async () => {
			const { text, params } = buildUpdateQuery(dialect, ports.table, id, changes);

			const [record] = await repository.unsafe<TEntity & Record<string, unknown>>(text, params);

			const entity = record === undefined ? null : repository.hydrateRow(record);

			if (entity) {
				await repository.publish('updated', entity);
			}

			return entity;
		}),
	);
}

export async function updateRowByIdOrThrow<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	id: TEntity[PrimaryKey],
	changes: UpdateValues<TEntity, PrimaryKey>,
	errorFactory: ErrorFactory<TEntity[PrimaryKey]> | undefined,
): Promise<TEntity> {
	const record = await ports.updateById(id, changes);

	if (record) {
		return record;
	}

	throw (
		errorFactory?.(id) ??
		new RecordNotFoundError(`${ports.table.name} ${String(id)} was not found.`)
	);
}

export async function deleteRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(ports: RepositoryPorts<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<boolean> {
	if (resolveSoftDeleteColumn(ports.table)) {
		return await ports.softDeleteById(id);
	}

	return await ports.forceDeleteById(id);
}

export async function softDeleteRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(ports: RepositoryPorts<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<TEntity | null> {
	const dialect = ports.dialect;

	ports.assertMutation('deleted');

	return await ports.mutation('deleted', (repository) =>
		withDatabaseErrorHandling(async () => {
			const { text, params } = buildSoftDeleteByIdQuery(dialect, ports.table, id, new Date());

			const [record] = await repository.unsafe<TEntity & Record<string, unknown>>(text, params);

			if (!record) {
				return null;
			}

			const deleted = repository.hydrateRow(record);

			await repository.publish('deleted', deleted);

			return deleted;
		}),
	);
}

export async function forceDeleteRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(ports: RepositoryPorts<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<boolean> {
	const dialect = ports.dialect;

	ports.assertMutation('force-deleted');

	return await ports.mutation('force-deleted', (repository) =>
		withDatabaseErrorHandling(async () => {
			const { text, params } = buildDeleteByIdQuery(dialect, ports.table, id);

			const [row] = await repository.unsafe<DeletedRow>(text, params);

			if (!row) {
				return false;
			}

			await repository.publishForceDeleted(id);

			return true;
		}),
	);
}

export async function restoreRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(ports: RepositoryPorts<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<TEntity | null> {
	const dialect = ports.dialect;

	ports.assertMutation('restored');

	return await ports.mutation('restored', (repository) =>
		withDatabaseErrorHandling(async () => {
			const { text, params } = buildRestoreByIdQuery(dialect, ports.table, id);

			const [record] = await repository.unsafe<TEntity & Record<string, unknown>>(text, params);

			if (!record) {
				return null;
			}

			const entity = repository.hydrateRow(record);

			await repository.publish('restored', entity);

			return entity;
		}),
	);
}
