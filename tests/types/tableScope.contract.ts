/** Compiled by the type check; never executed. */

import type { DatabaseSession } from '#core/database/session';
import { defineTable } from '#core/database/table';

type Row = { id: number; workspace_id: number; title: string };

export function tableScopeContracts(database: DatabaseSession) {
	const table = defineTable<Row, 'id'>({
		name: 'scope_contract',
		primaryKey: 'id',
		columns: ['id', 'workspace_id', 'title'],
	});

	const selected = database.table(table).where({ workspace_id: 7 }).protectWhere();

	const changed: Promise<number> = selected.where({ id: 1 }).update({ title: 'selected' });

	void changed;
}
