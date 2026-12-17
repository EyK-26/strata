import { enableTenantRlsSql } from '../../../src/core/tenant/enableTenantRls.ts';

import type { StarterFeaturePlan } from './featurePlan.ts';
import { CREDENTIAL_HOME_TENANT_FUNCTION, credentialHomeTenantSql } from './renderMigrations.ts';

const credentialIntegrityMigrationName = '0012_upgrade_credential_integrity';

type Step = { readonly when?: string; readonly statements: readonly string[] };

function columnMissing(table: string, column: string): string {
	return `SELECT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}') AS holds`;
}

function foreignKeyMissing(table: string, column: string, referenced: string): string {
	return `SELECT NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1] WHERE c.contype = 'f' AND c.conrelid = to_regclass('${table}') AND c.confrelid = to_regclass('${referenced}') AND cardinality(c.conkey) = 1 AND a.attname = '${column}') AS holds`;
}

function deleteOrphans(table: string): string {
	return `DELETE FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ${table}.user_id)`;
}

function userReference(table: string): Step {
	return {
		when: foreignKeyMissing(table, 'user_id', 'users'),
		statements: [
			`ALTER TABLE ${table} ADD CONSTRAINT ${table}_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE`,
		],
	};
}

/** Users whose home workspace row is missing stop the upgrade; it never reassigns them. */
const MISSING_TENANT_GUARD = `DO $strata_upgrade$
DECLARE
  missing bigint;
BEGIN
  SELECT count(*) INTO missing FROM users u WHERE NOT EXISTS (SELECT 1 FROM tenant t WHERE t.id = u.tenant_id);
  IF missing > 0 THEN
    RAISE EXCEPTION '${credentialIntegrityMigrationName}: % users have a tenant_id without a tenant row. Create those tenants or move the users to an existing tenant, then migrate again.', missing;
  END IF;
END
$strata_upgrade$`;

function credentialTables(plan: StarterFeaturePlan) {
	const { users, cookie, token } = plan.decisions;

	return {
		owned: [...(users ? ['auth_one_time_tokens'] : []), ...(cookie ? ['sessions'] : [])],
		tokens: token ? ['api_tokens'] : [],
	};
}

function upgradeSteps(plan: StarterFeaturePlan): Step[] {
	const { rls, schemaTenants } = plan.decisions;

	const { owned, tokens } = credentialTables(plan);

	const forced = rls ? ['users', ...owned, ...tokens] : [];

	const steps: Step[] = [
		// Forced RLS also filters the table owner: read every row while the upgrade runs.
		{ statements: forced.map((table) => `ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`) },
	];

	if (schemaTenants) {
		steps.push(
			{
				statements: [
					...(rls
						? []
						: [
								// ON CONFLICT would still draw a tenant id; leave the sequence alone when present.
								"INSERT INTO tenant (slug) SELECT 'default' WHERE NOT EXISTS (SELECT 1 FROM tenant WHERE slug = 'default')",
							]),
					MISSING_TENANT_GUARD,
				],
			},
			{
				when: foreignKeyMissing('users', 'tenant_id', 'tenant'),
				statements: [
					'ALTER TABLE users ADD CONSTRAINT users_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES tenant(id) ON DELETE NO ACTION',
				],
			},
			{ statements: ['ALTER TABLE users ALTER COLUMN tenant_id DROP DEFAULT'] },
		);
	}

	// Credentials of deleted users can no longer be used; the new foreign keys reject them.
	steps.push({ statements: [...owned, ...tokens].map(deleteOrphans) });

	if (rls) {
		steps.push(
			{
				when: "SELECT COALESCE((SELECT NOT indisunique FROM pg_index WHERE indexrelid = to_regclass('idx_users_tenant_id')), true) AS holds",
				statements: [
					'DROP INDEX IF EXISTS idx_users_tenant_id',
					'CREATE UNIQUE INDEX idx_users_tenant_id ON users(tenant_id,id)',
				],
			},
			{
				when: "SELECT to_regprocedure('strata_credential_home_tenant()') IS NULL AS holds",
				statements: [`CREATE ${CREDENTIAL_HOME_TENANT_FUNCTION}`],
			},
		);

		for (const table of owned) {
			const [, ...constraints] = credentialHomeTenantSql(table);

			steps.push({
				when: columnMissing(table, 'owner_tenant_id'),
				statements: [
					`ALTER TABLE ${table} ADD COLUMN owner_tenant_id INTEGER`,
					`UPDATE ${table} SET owner_tenant_id = u.tenant_id FROM users u WHERE u.id = ${table}.user_id`,
					`ALTER TABLE ${table} ALTER COLUMN owner_tenant_id SET NOT NULL`,
					...constraints,
				],
			});
		}

		if (plan.layers.extras.billing) {
			steps.push({
				when: "SELECT NOT relforcerowsecurity AS holds FROM pg_class WHERE oid = to_regclass('subscription')",
				statements: [enableTenantRlsSql('subscription').trim()],
			});
		}
	} else {
		steps.push(...owned.map(userReference));
	}

	steps.push(...tokens.map(userReference), {
		statements: forced.map((table) => `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`),
	});

	return steps.filter((step) => step.statements.length > 0);
}

function renderStep(step: Step): string {
	const calls = step.statements.map((sql) => `await db.unsafe(${JSON.stringify(sql)});`);

	if (!step.when) {
		return calls.map((call) => `    ${call}`).join('\n');
	}

	return `    if (await holds(db, ${JSON.stringify(step.when)})) {
${calls.map((call) => `      ${call}`).join('\n')}
    }`;
}

/**
 * Brings a database created from an earlier starter 0001 to this release's credential
 * schema. Every step checks the catalog first, so a newly generated app is unchanged.
 */
function renderCredentialIntegrityMigration(plan: StarterFeaturePlan): string {
	return `import type { Migration, MigrationDatabase } from "@getstrata/core/database/migrations/types";

async function holds(db: MigrationDatabase, query: string): Promise<boolean> {
  const [row] = await db.unsafe<{ holds: boolean }>(query);

  return row?.holds === true;
}

// Upgrades a schema created by an earlier starter 0001: credential foreign keys${plan.decisions.rls ? ', the\n// credential home workspace column, its index and policy,' : ''} and the users' home workspace
// reference. Credentials whose user no longer exists are deleted. A newly generated app is unchanged.
const migration: Migration = {
  name: "${credentialIntegrityMigrationName}",
  async up(db) {
${upgradeSteps(plan).map(renderStep).join('\n\n')}
  },
  async down() {
    // 0001 creates the same schema for a new app; rolling back keeps the constraints.
  },
};

export default migration;
`;
}

export { credentialIntegrityMigrationName, renderCredentialIntegrityMigration };
