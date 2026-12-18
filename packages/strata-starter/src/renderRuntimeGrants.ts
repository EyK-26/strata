import type { PostgresRuntimeGrants } from '../../../src/core/tenant/enableTenantRls.ts';

import type { StarterFeaturePlan } from './featurePlan.ts';

/**
 * Runtime-role privileges of the starter's own RLS tables that differ from the tenant-owned
 * default (forced RLS: SELECT, INSERT, UPDATE, DELETE). Framework tables are not listed.
 */
function starterRuntimeGrants(plan: StarterFeaturePlan): PostgresRuntimeGrants {
	const { extras } = plan.layers;

	return {
		...(plan.decisions.initialAdmin ? { initial_admin_provisioning: null } : {}),
		...(extras.billing
			? {
					// Stripe event ids are global; the runtime only records that an id was applied.
					stripe_webhook_event: { privileges: ['INSERT'], shared: true },
					subscription: { privileges: ['SELECT'], forced: true },
				}
			: {}),
		...(extras.webhooks
			? {
					webhook_deliveries: { privileges: ['INSERT'] },
					webhooks: { privileges: ['SELECT'] },
				}
			: {}),
	};
}

function renderRuntimeGrantsTs(plan: StarterFeaturePlan): string {
	const entries = Object.entries(starterRuntimeGrants(plan)).map(([table, grant]) => {
		const value = grant
			? `{ ${[
					`privileges: ${JSON.stringify(grant.privileges)}`,
					...(grant.forced ? ['forced: true'] : []),
					...(grant.shared ? ['shared: true'] : []),
				].join(', ')} }`
			: 'null';

		return `  ${table}: ${value},`;
	});

	return `import type { PostgresRuntimeGrants } from "@getstrata/core/tenant/enableTenantRls";

/**
 * The runtime role's privileges on this app's own tables, applied after every migration
 * (TENANCY_DRIVER=rls). List a table here when it needs something other than the default:
 * a table that forces row-level security receives SELECT, INSERT, UPDATE, DELETE, and a
 * plain table keeps the grants its migration writes. \`forced\` grants only while the table
 * forces RLS, \`shared\` exempts a table every tenant may read from the isolation check, and
 * \`null\` withholds every runtime privilege.
 */
export const runtimeGrants: PostgresRuntimeGrants = ${entries.length ? `{\n${entries.join('\n')}\n}` : '{}'};
`;
}

export { renderRuntimeGrantsTs, starterRuntimeGrants };
