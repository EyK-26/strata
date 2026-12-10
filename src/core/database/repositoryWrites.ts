import { withDatabaseErrorHandling } from '@getstrata/core/database/errors';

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
import type { ErrorFactory, RepositoryPorts } from './repositoryPorts.ts';
import type { MutationValues, QueryOptions, QueryWhere, UpdateValues } from './types.ts';

/**
 * Row writes: upsert, increments, create, set-based and by-id updates, soft/force
 * deletes and restores. Postgres/SQLite read rows back via RETURNING; MySQL re-reads
 * them inside a write transaction on the reselected repository's ports.
 */

type DeletedRow = { deleted_id: string | number };

function mysqlRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	id: unknown,
	onlyTrashed = false,
): Promise<TEntity | null> {
	if (id === undefined || id === null) {
		throw new Error(
			`MySQL write to ${ports.table.name} did not identify its persisted primary key.`,
		);
	}

	return ports.firstOrNull({ [ports.table.primaryKey]: id } as QueryWhere<TEntity>, {
		withTrashed: true,
		...(onlyTrashed ? { onlyTrashed: true } : {}),
	});
}

function mysqlAffected(row: { affectedRows?: number } | undefined): number {
	const count = row?.affectedRows;

	if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
		throw new Error('MySQL mutations require affectedRows metadata from the framework adapter.');
	}

	return count;
}

async function mysqlWriteById<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	query: { text: string; params: unknown[] },
	id: TEntity[PrimaryKey],
	onlyTrashed = false,
	allowUnchanged = false,
): Promise<TEntity | null> {
	const [row] = await ports.unsafe<{ affectedRows?: number }>(query.text, query.params);

	if (!mysqlAffected(row)) {
		if (!allowUnchanged) {
			return null;
		}

		// mysql2 can report changed rows instead of matched rows. An unchanged
		// update still returns its live row; default scopes exclude deleted rows.
		return ports.findById(id);
	}

	return mysqlRow(ports, id, onlyTrashed);
}

export async function upsertRow<TEntity extends object, PrimaryKey extends keyof TEntity & string>(
	ports: RepositoryPorts<TEntity, PrimaryKey>,
	values: MutationValues<TEntity>,
	conflictColumns: readonly (keyof TEntity & string)[],
	updateColumns: readonly (keyof TEntity & string)[] | undefined,
): Promise<TEntity | null> {
	values = await ports.transformWrite('created', values);
	const dialect = ports.dialect;

	if (dialect.driver === 'mysql') {
		return ports.mysqlMutation((repository) =>
			withDatabaseErrorHandling(async () => {
				// MySQL uses every unique index, not a named ON CONFLICT target. Require
				// actual conflict values for a deterministic readback when insertId is zero.
				const where: Record<string, unknown> = {};

				for (const column of conflictColumns) {
					if (
						!ports.table.columns.includes(column) ||
						values[column] === undefined ||
						values[column] === null
					) {
						throw new Error('MySQL upsert requires non-null supplied conflict-column values.');
					}

					where[column] = values[column];
				}

				const query = buildUpsertQuery(
					dialect,
					ports.table,
					values,
					conflictColumns,
					updateColumns,
				);

				const supplied = ports.table.columns.filter((column) => values[column] !== undefined);

				const updates =
					updateColumns ?? supplied.filter((column) => !conflictColumns.includes(column));

				const doNothing = !updates.some((column) => supplied.includes(column));

				const existing = doNothing
					? await repository.firstOrNull(where as QueryWhere<TEntity>, {
							withTrashed: true,
							lock: { mode: 'update' },
						})
					: null;

				const [result] = await repository.unsafe<{
					insertId?: number | string;
					affectedRows?: number;
				}>(query.text, query.params);

				mysqlAffected(result);

				if (doNothing && existing) {
					return null;
				}

				const generated = result?.insertId;

				const row =
					generated !== undefined && String(generated) !== '0'
						? await mysqlRow(repository, generated)
						: await repository.firstOrNull(where as QueryWhere<TEntity>, {
								withTrashed: true,
							});

				if (!row) {
					throw new Error(
						'MySQL upsert could not resolve the persisted row; transaction rolled back.',
					);
				}

				return row;
			}),
		);
	}

	return await withDatabaseErrorHandling(async () => {
		const { text, params } = buildUpsertQuery(
			dialect,
			ports.table,
			values,
			conflictColumns,
			updateColumns,
		);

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
): Promise<TEntity | null> {
	const dialect = ports.dialect;

	if (dialect.driver === 'mysql') {
		return ports.mysqlMutation((repository) =>
			withDatabaseErrorHandling(() =>
				mysqlWriteById(
					repository,
					buildIncrementQuery(dialect, ports.table, id, column, amount, extra),
					id,
					false,
					true,
				),
			),
		);
	}

	return await withDatabaseErrorHandling(async () => {
		const { text, params } = buildIncrementQuery(dialect, ports.table, id, column, amount, extra);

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
	values = await ports.transformWrite('created', values);

	if (dialect.driver === 'mysql') {
		return ports.mysqlMutation((repository) =>
			withDatabaseErrorHandling(async () => {
				const query = buildInsertQuery(dialect, ports.table, values);

				const [result] = await repository.unsafe<{
					insertId?: number | string;
					affectedRows?: number;
				}>(query.text, query.params);

				mysqlAffected(result);
				const key =
					String(result?.insertId ?? '0') !== '0'
						? result?.insertId
						: values[ports.table.primaryKey];

				const row = await mysqlRow(repository, key);

				if (!row) {
					throw new Error(`Insert into ${ports.table.name} did not return a record.`);
				}

				await repository.publish('created', row);

				return row;
			}),
		);
	}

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
		changes,
		options,
		columns,
	);

	return withDatabaseErrorHandling(() => ports.unsafe<Pick<TEntity, K>>(text, params));
}

/** Not async: a query-builder error surfaces from the caller's own async terminal. */
export function executeConditionalWrite<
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
		changes,
		options,
	);

	return withDatabaseErrorHandling(async () => {
		const rows = await ports.unsafe<{ affectedRows?: number }>(text, params);

		if (dialect.driver !== 'mysql') {
			return rows.length;
		}

		const affected = rows[0]?.affectedRows;

		if (!Number.isSafeInteger(affected) || affected === undefined || affected < 0) {
			throw new Error(
				'MySQL conditional writes require affectedRows metadata from the framework adapter.',
			);
		}

		return affected;
	});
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
	// Every key of UpdateValues is a key of TEntity, but TypeScript cannot relate the generic
	// Partial<Omit<...>> to Partial<TEntity>.
	changes = await ports.transformWrite('updated', changes as Partial<TEntity>);

	if (dialect.driver === 'mysql') {
		return ports.mysqlMutation((repository) =>
			withDatabaseErrorHandling(async () => {
				const row = await mysqlWriteById(
					repository,
					buildUpdateQuery(dialect, ports.table, id, changes),
					id,
					false,
					true,
				);

				if (row) {
					await repository.publish('updated', row);
				}

				return row;
			}),
		);
	}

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

	throw errorFactory?.(id) ?? new Error(`${ports.table.name} ${String(id)} was not found.`);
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
>(ports: RepositoryPorts<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<boolean> {
	const dialect = ports.dialect;

	ports.assertMutation('deleted');

	if (dialect.driver === 'mysql') {
		return ports.mysqlMutation((repository) =>
			withDatabaseErrorHandling(async () => {
				const row = await mysqlWriteById(
					repository,
					buildSoftDeleteByIdQuery(dialect, ports.table, id, new Date()),
					id,
					true,
				);

				if (!row) {
					return false;
				}

				await repository.publish('deleted', row);

				return true;
			}),
		);
	}

	return await ports.mutation('deleted', (repository) =>
		withDatabaseErrorHandling(async () => {
			const { text, params } = buildSoftDeleteByIdQuery(dialect, ports.table, id, new Date());

			const [record] = await repository.unsafe<TEntity & Record<string, unknown>>(text, params);

			if (!record) {
				return false;
			}

			await repository.publish('deleted', repository.hydrateRow(record));

			return true;
		}),
	);
}

export async function forceDeleteRowById<
	TEntity extends object,
	PrimaryKey extends keyof TEntity & string,
>(ports: RepositoryPorts<TEntity, PrimaryKey>, id: TEntity[PrimaryKey]): Promise<boolean> {
	const dialect = ports.dialect;

	ports.assertMutation('force-deleted');

	if (dialect.driver === 'mysql') {
		return ports.mysqlMutation((repository) =>
			withDatabaseErrorHandling(async () => {
				const query = buildDeleteByIdQuery(dialect, ports.table, id);

				const [result] = await repository.unsafe<{
					affectedRows?: number;
				}>(query.text, query.params);

				if (!mysqlAffected(result)) {
					return false;
				}

				await repository.publishForceDeleted(id);

				return true;
			}),
		);
	}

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

	if (dialect.driver === 'mysql') {
		return ports.mysqlMutation((repository) =>
			withDatabaseErrorHandling(async () => {
				const row = await mysqlWriteById(
					repository,
					buildRestoreByIdQuery(dialect, ports.table, id),
					id,
				);

				if (row) {
					await repository.publish('restored', row);
				}

				return row;
			}),
		);
	}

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
