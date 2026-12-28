import { enableWorkspaceRlsSql, RLS_HELPER_SQL } from '#core/workspace/enableWorkspaceRls';

/** The setting functions, and row-level security by `workspace_id` on each of these tables. */
export function isolateTablesSql(...tables: readonly string[]): string {
	return [RLS_HELPER_SQL, ...tables.map(enableWorkspaceRlsSql)].join('\n');
}
