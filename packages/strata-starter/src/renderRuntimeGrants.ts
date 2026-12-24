function renderRuntimeGrantsTs(): string {
	return `import type { PostgresRuntimeGrants } from "@getstrata/core/tenant/enableTenantRls";

/**
 * The runtime role's privileges on this app's own tables, applied after every migration
 * (TENANCY_DRIVER=rls). List a table here when it needs something other than the default:
 * a table that forces row-level security receives SELECT, INSERT, UPDATE, DELETE, and a
 * plain table keeps any explicit grants its migration writes. Declare every public
 * table shared across tenants with \`shared: true\`. \`forced\` grants only while the
 * table forces RLS and \`null\` withholds runtime privileges.
 */
export const runtimeGrants: PostgresRuntimeGrants = {};
`;
}

export { renderRuntimeGrantsTs };
