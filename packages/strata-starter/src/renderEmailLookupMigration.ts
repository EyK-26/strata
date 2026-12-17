import { generatedRlsBootstrapSql } from '../../../src/core/tenant/enableTenantRls.ts';

import type { StarterFeaturePlan } from './featurePlan.ts';
import { USERS_UPDATED_AT_TRIGGER } from './renderMigrations.ts';

const emailLookupMigrationName = '0013_user_email_lookup';

/**
 * Stops the upgrade, changing nothing, when a row cannot get a usable lookup: ciphertext
 * without one cannot be found by email, and addresses that differ only in case or spacing
 * would share one.
 */
const LOOKUP_GUARD = `DO $strata_upgrade$
DECLARE
  missing bigint;
  shared bigint;
BEGIN
  SELECT count(*) INTO missing FROM users WHERE email_lookup IS NULL;
  IF missing > 0 THEN
    RAISE EXCEPTION '${emailLookupMigrationName}: % users store an encrypted email without a lookup value. Restore their email_lookup values, then migrate again.', missing;
  END IF;
  SELECT count(*) INTO shared FROM (SELECT email_lookup FROM users GROUP BY email_lookup HAVING count(*) > 1) duplicates;
  IF shared > 0 THEN
    RAISE EXCEPTION '${emailLookupMigrationName}: % email addresses belong to more than one user once case and surrounding spaces are ignored. Merge or rename those accounts, then migrate again.', shared;
  END IF;
END
$strata_upgrade$`;

/** The UNIQUE constraint a new 0001 schema declares on the column, under the same name. */
const LOOKUP_UNIQUE = `DO $strata_upgrade$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.users'::regclass AND conname = 'users_email_lookup_key') THEN
    ALTER TABLE users ADD CONSTRAINT users_email_lookup_key UNIQUE (email_lookup);
  END IF;
END
$strata_upgrade$`;

function upgradeStatements(plan: StarterFeaturePlan): string[] {
	const rls = plan.decisions.rls;

	return [
		// Forced RLS also filters the table owner: read every row while the upgrade runs.
		...(rls ? ['ALTER TABLE users NO FORCE ROW LEVEL SECURITY'] : []),
		'ALTER TABLE users ADD COLUMN IF NOT EXISTS email_lookup TEXT',
		"UPDATE users SET email_lookup = LOWER(TRIM(email)) WHERE email_lookup IS NULL AND email NOT LIKE 'enc:%'",
		LOOKUP_GUARD,
		'ALTER TABLE users ALTER COLUMN email_lookup SET NOT NULL',
		LOOKUP_UNIQUE,
		// SCIM meta.lastModified. Existing rows start at their creation time.
		'ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ',
		'UPDATE users SET updated_at = created_at WHERE updated_at IS NULL',
		'ALTER TABLE users ALTER COLUMN updated_at SET DEFAULT NOW()',
		'ALTER TABLE users ALTER COLUMN updated_at SET NOT NULL',
		...USERS_UPDATED_AT_TRIGGER,
		...(rls
			? [
					// Identifier lookups by email now match the lookup column.
					generatedRlsBootstrapSql(['users']).trim(),
					'DROP POLICY IF EXISTS workspace_initial ON workspace_memberships',
					`CREATE POLICY workspace_initial ON workspace_memberships FOR INSERT
    WITH CHECK (role = 'member' AND status = 'active' AND EXISTS (
      SELECT 1 FROM users u WHERE u.id = workspace_memberships.user_id
      AND u.tenant_id = workspace_memberships.tenant_id
      AND u.email_lookup = app_bypass_identifier()
    ))`,
					'ALTER TABLE users FORCE ROW LEVEL SECURITY',
				]
			: []),
	];
}

/**
 * Adds `users.email_lookup` and `users.updated_at` to a database created by an earlier starter 0001. Account lookups,
 * uniqueness and the RLS identifier use it, and field encryption stores `email` as ciphertext
 * next to it. Existing plaintext rows get their normalized address; a new app is unchanged.
 */
function renderEmailLookupMigration(plan: StarterFeaturePlan): string {
	const calls = upgradeStatements(plan)
		.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`)
		.join('\n');

	return `import type { Migration } from "@getstrata/core/database/migrations/types";

// Upgrades a users table created by an earlier starter 0001 with the email lookup and
// updated_at columns. Plaintext rows get LOWER(TRIM(email)); with FEATURE_FIELD_ENCRYPTION=true,
// encrypt them afterwards with \`bun strata encryption:rotate\`.
const migration: Migration = {
  name: "${emailLookupMigrationName}",
  async up(db) {
${calls}
  },
  async down() {
    // 0001 creates the same column for a new app, and encrypted rows depend on it.
  },
};

export default migration;
`;
}

export { emailLookupMigrationName, renderEmailLookupMigration };
