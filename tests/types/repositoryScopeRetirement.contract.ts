/** Compiled against source and packed declarations; never executed. */
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import {
	defineRepository,
	type RepositoryHooks,
} from '@getstrata/core/database/definitions';
import type { DatabaseSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';

type Row = { id: number; tenant_id: number; title: string };

export function repositoryScopeContracts(database: DatabaseSession) {
	const table = defineTable<Row, 'id'>({
		name: 'scope_contract',
		primaryKey: 'id',
		columns: ['id', 'tenant_id', 'title'],
	});
	const hooks: RepositoryHooks<Row, 'id'> = {
		// @ts-expect-error Query transformation is not a repository hook.
		transformQuery: () => ({ where: { tenant_id: 7 } }),
	};

	void hooks;
	defineRepository({
		name: 'invalid_scope',
		table,
		dependencies: [],
		hooks: {
			// @ts-expect-error Repository definitions reject the retired hook.
			transformQuery: () => ({ where: { tenant_id: 7 } }),
		},
		create: (binding) => new BaseRepository(binding),
	});
	const definition = defineRepository({
		name: 'explicit_scope',
		table,
		dependencies: [],
		create: (binding) => new BaseRepository(binding),
	});
	const selected = database.repository(definition).query({ tenant_id: 7 }).protectWhere();
	const changed: Promise<number> = selected.where({ id: 1 }).update({ title: 'selected' });

	void changed;
}
