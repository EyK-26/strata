import * as Query from '#core/database/query';
import { buildHasManyThroughQuery, buildPivotLookupQuery } from '#core/database/relationQueries';
import { defineTable } from '#core/database/table';

/** Compiled only; negatives are never executed. */
export function explicitCompilerContracts() {
	const table = defineTable<{ id: number; label: string }, 'id'>({
		name: 'widgets',
		primaryKey: 'id',
		columns: ['id', 'label'],
	});

	const selected: { text: string; params: unknown[] } = Query.buildSelectQuery(table, {
		where: { id: 1 },
	});

	const inserted: { text: string; params: unknown[] } = Query.buildInsertQuery(table, {
		label: 'ready',
	});

	const through = buildHasManyThroughQuery(
		table,
		{ throughTable: 'owners', firstKey: 'group_id', secondLocalKey: 'id', secondKey: 'id' },
		[1],
		{},
	);

	const pivot: { text: string; params: readonly unknown[] } = buildPivotLookupQuery(
		{ pivotTable: 'widget_owner', foreignPivotKey: 'owner_id' },
		[1],
	);

	const parsed = Query.parseQualifiedColumn('widgets.id');

	const deleted: string | null = Query.resolveSoftDeleteColumn(table);

	const eager: '__strata_eager_row_number' = Query.EAGER_ROW_NUMBER;

	return { selected, inserted, through, pivot, parsed, deleted, eager };
}
