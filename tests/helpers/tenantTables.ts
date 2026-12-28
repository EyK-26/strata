import { enableTenantRlsSql, RLS_HELPER_SQL } from '#core/tenant/enableTenantRls';

/** The setting functions, and row-level security by `tenant_id` on each of these tables. */
export function isolateTablesSql(...tables: readonly string[]): string {
	return [RLS_HELPER_SQL, ...tables.map(enableTenantRlsSql)].join('\n');
}
