import { expect, test } from 'bun:test';

import {
	belongsTo,
	belongsToMany,
	hasMany,
	hasManyThrough,
	morphMany,
	morphTo,
} from '#core/database/relationships';
import { defineTable } from '#core/database/table';

import { withTables } from '../../helpers/boundTableHarness';
import type { DatabaseConnection } from '../../helpers/databaseConnection';

type Row = { id: number; owner_id: number | null; kind: string | null };

const table = defineTable<Row, 'id'>({
	name: 'null_key_rows',
	primaryKey: 'id',
	columns: ['id', 'owner_id', 'kind'],
});

class NullKeyConnection implements DatabaseConnection {
	calls = 0;
	rows: Row[] = [];

	async unsafe<T>(): Promise<T[]> {
		this.calls += 1;

		return this.rows.map((row) => ({ ...row })) as T[];
	}
}

test('parents without a key send no relation statement', async () => {
	const connection = new NullKeyConnection();

	await withTables(connection, [table] as const, async ([rows]) => {
		const owned = { localKey: 'owner_id', foreignKey: 'owner_id' } as const;

		const loads = {
			hasMany: () =>
				rows
					.clone()
					.withHasMany(
						'related',
						hasMany<Row, Row, 'owner_id', 'owner_id'>({ name: 'related', ...owned }),
						rows,
					),
			belongsTo: () =>
				rows.clone().withBelongsTo(
					'related',
					belongsTo<Row, Row, 'owner_id', 'id'>({
						name: 'related',
						foreignKey: 'owner_id',
						ownerKey: 'id',
					}),
					rows,
				),
			belongsToMany: () =>
				rows.clone().withBelongsToMany(
					'related',
					belongsToMany<Row, Row, Row, 'owner_id', 'id', 'owner_id', 'id'>({
						name: 'related',
						pivotTable: 'null_key_pivot',
						parentKey: 'owner_id',
						relatedKey: 'id',
						foreignPivotKey: 'owner_id',
						relatedPivotKey: 'id',
					}),
					rows,
				),
			hasManyThrough: () =>
				rows.clone().withHasManyThrough(
					'related',
					hasManyThrough<Row, Row, 'owner_id', 'owner_id', 'id', 'owner_id'>({
						name: 'related',
						localKey: 'owner_id',
						throughTable: 'null_key_bridges',
						firstKey: 'owner_id',
						secondLocalKey: 'id',
						secondKey: 'owner_id',
						throughParentKey: 'source_parent',
					}),
					rows,
				),
			morphMany: () =>
				rows.clone().withMorphMany(
					'related',
					morphMany<Row, Row, 'owner_id', 'kind', 'owner_id'>({
						name: 'related',
						localKey: 'owner_id',
						morphTypeKey: 'kind',
						morphIdKey: 'owner_id',
						morphType: 'row',
					}),
					rows,
				),
			morphTo: () =>
				rows.clone().withMorphTo(
					'related',
					morphTo<Row, 'kind', 'owner_id'>({
						name: 'related',
						morphTypeKey: 'kind',
						morphIdKey: 'owner_id',
					}),
					new Map([['row', rows]]),
				),
		};

		for (const [kind, load] of Object.entries(loads)) {
			for (const parents of [[], [{ id: 1, owner_id: null, kind: 'row' }]]) {
				connection.rows = parents;
				connection.calls = 0;

				expect(await load().get()).toHaveLength(parents.length);
				expect({ kind, calls: connection.calls }).toEqual({ kind, calls: 1 });
			}
		}
	});
});
