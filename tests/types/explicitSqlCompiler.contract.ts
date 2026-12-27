import { buildSelectQuery, EAGER_ROW_NUMBER } from '#core/database/querySelect';
import { parseQualifiedColumn } from '#core/database/querySql';
import { resolveSoftDeleteColumn } from '#core/database/queryWhere';
import { buildInsertQuery } from '#core/database/queryWrite';
import { buildHasManyThroughQuery, buildPivotLookupQuery } from '#core/database/relationQueries';
import { defineTable } from '#core/database/table';

/** Compiled only; negatives are never executed. */
export function explicitCompilerContracts() {
	const table = defineTable<{ id: number; label: string }, 'id'>({
		name: 'widgets',
		primaryKey: 'id',
		columns: ['id', 'label'],
	});

	const selected: { text: string; params: unknown[] } = buildSelectQuery(table, {
		where: { id: 1 },
	});

	const inserted: { text: string; params: unknown[] } = buildInsertQuery(table, {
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

	const parsed = parseQualifiedColumn('widgets.id');

	const deleted: string | null = resolveSoftDeleteColumn(table);

	const eager: '__strata_eager_row_number' = EAGER_ROW_NUMBER;

	return { selected, inserted, through, pivot, parsed, deleted, eager };
}
