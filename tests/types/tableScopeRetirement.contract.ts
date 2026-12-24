/** Compiled against source and packed declarations; never executed. */
import { Model } from '@getstrata/core/database/model';

class ScopeRecord extends Model<Row, 'id'> {}

import { defineModel, type ModelHooks } from '@getstrata/core/database/definitions';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

type Row = { id: number; tenant_id: number; title: string };

export function tableScopeContracts(database: DatabaseSession) {
	const table = defineTable<Row, 'id'>({
		name: 'scope_contract',
		primaryKey: 'id',
		columns: ['id', 'tenant_id', 'title'],
	});

	const hooks: ModelHooks<Row, 'id'> = {
		// @ts-expect-error Query transformation is not a model hook.
		transformQuery: () => ({ where: { tenant_id: 7 } }),
	};

	void hooks;
	defineModel({
		name: 'invalid_scope',
		table,
		dependencies: [],
		hooks: {
			// @ts-expect-error Model definitions have no query transformation hook.
			transformQuery: () => ({ where: { tenant_id: 7 } }),
		},
		attributes: {},
		construct: (state, binding) => new ScopeRecord(state, binding),
	});
	const selected = database.table(table).where({ tenant_id: 7 }).protectWhere();

	const changed: Promise<number> = selected.where({ id: 1 }).update({ title: 'selected' });

	void changed;
}
