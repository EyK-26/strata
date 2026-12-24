import {
	enableTenantRlsSql,
	enableUserOwnedRlsSql,
	generatedRlsBootstrapSql,
} from '@getstrata/core/tenant/enableTenantRls';

import { auditLogStatements } from '../../../src/core/audit/auditSchema.ts';

import { starterCredentialTables, type StarterFeaturePlan } from './featurePlan.ts';

/** Column fragments shared by the generated PostgreSQL schema migrations. */
const SQL_COLUMNS = Object.freeze({
	id: 'SERIAL PRIMARY KEY',
	text: 'TEXT',
	keyText: 'TEXT',
	defaultText: 'TEXT',
	timestamp: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()',
	timestampNull: 'TIMESTAMPTZ',
	bool: 'BOOLEAN NOT NULL DEFAULT FALSE',
});

function samlTable(): string {
	const d = SQL_COLUMNS;

	return `CREATE TABLE IF NOT EXISTS auth_saml_assertions (
    assertion_id ${d.keyText} PRIMARY KEY,
    consumed_at ${d.timestamp}
  )`;
}

function samlRequests(): string[] {
	return [
		`CREATE TABLE IF NOT EXISTS auth_saml_requests (
    request_key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`,
		'CREATE INDEX auth_saml_requests_expiry ON auth_saml_requests (expires_at)',
	];
}

function enterpriseIdentityStatements(plan: StarterFeaturePlan): string[] {
	return [
		`CREATE TABLE IF NOT EXISTS auth_external_identities (
    binding_key TEXT PRIMARY KEY CHECK (binding_key ~ '^sso:[0-9a-f]{64}$'),
    provider_key TEXT NOT NULL CHECK (provider_key ~ '^[0-9a-f]{64}$'),
    workspace_id INTEGER NOT NULL CHECK (workspace_id > 0)${plan.decisions.rls ? ' REFERENCES tenant(id) ON DELETE CASCADE' : ''},
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE (workspace_id, user_id, provider_key)
  )`,
		'CREATE INDEX auth_external_identities_user ON auth_external_identities (user_id)',
		...(plan.decisions.rls
			? [
					'ALTER TABLE auth_external_identities ENABLE ROW LEVEL SECURITY',
					'ALTER TABLE auth_external_identities FORCE ROW LEVEL SECURITY',
					'CREATE POLICY external_identity_binding ON auth_external_identities USING (binding_key = (SELECT app_bypass_identifier())) WITH CHECK (binding_key = (SELECT app_bypass_identifier()))',
				]
			: []),
	];
}

function scimProfileStatements(plan: StarterFeaturePlan): string[] {
	return [
		`CREATE TABLE IF NOT EXISTS auth_scim_profiles (
    id UUID PRIMARY KEY,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL UNIQUE,
    user_name TEXT NOT NULL CHECK (length(user_name) BETWEEN 1 AND 254),
    user_name_key TEXT NOT NULL,
    external_id TEXT,
    name JSONB NOT NULL CHECK (jsonb_typeof(name) = 'object'),
    display_name TEXT,
    email_type TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TIMESTAMPTZ,
    UNIQUE (tenant_id, user_name_key),
    UNIQUE (tenant_id, external_id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
  )`,
		...(plan.decisions.rls ? [enableTenantRlsSql('auth_scim_profiles')] : []),
	];
}

function tokenTable(plan: StarterFeaturePlan): string {
	const d = SQL_COLUMNS;

	return `CREATE TABLE IF NOT EXISTS api_tokens (
    id ${d.id},
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,${plan.decisions.rls ? '\n    tenant_id INTEGER REFERENCES tenant(id),' : ''}
    name ${d.text} NOT NULL,
    token_hash ${d.keyText} NOT NULL UNIQUE,
    abilities ${d.defaultText} NOT NULL DEFAULT '[]',
    expires_at ${d.timestampNull},
    last_used_at ${d.timestampNull},
    created_at ${d.timestamp}
  )`;
}

function tenantTable(): string {
	const d = SQL_COLUMNS;

	return `CREATE TABLE IF NOT EXISTS tenant (
    id ${d.id},
    slug ${d.keyText} NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'))
  )`;
}

function tokenPolicies(): string[] {
	return [
		'CREATE INDEX IF NOT EXISTS idx_api_tokens_tenant_id ON api_tokens(tenant_id,user_id)',
		'CREATE INDEX IF NOT EXISTS idx_api_tokens_identifier ON api_tokens((user_id::text))',
		"COMMENT ON CONSTRAINT api_tokens_user_id_fkey ON api_tokens IS 'strata:cross-domain'",
		'DROP POLICY IF EXISTS token_owner ON api_tokens',
		`CREATE POLICY token_owner ON api_tokens
    USING (token_hash = app_bypass_identifier() OR user_id::text = app_bypass_identifier())
    WITH CHECK (user_id::text = app_bypass_identifier())`,
		`ALTER TABLE api_tokens ADD CONSTRAINT token_identity_has_no_abilities
    CHECK (tenant_id IS NOT NULL OR abilities::jsonb = '[]'::jsonb)`,
		'ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS token_membership',
		`ALTER TABLE api_tokens ADD CONSTRAINT token_membership FOREIGN KEY (tenant_id, user_id)
    REFERENCES workspace_memberships (tenant_id, user_id) ON DELETE CASCADE`,
	];
}

/** Keeps users.updated_at (SCIM meta.lastModified) current for every writer. */
const USERS_UPDATED_AT_TRIGGER: readonly string[] = [
	`CREATE OR REPLACE FUNCTION strata_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
    BEGIN
      IF ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
        NEW.updated_at := NOW();
      END IF;
      RETURN NEW;
    END;
    $$`,
	'DROP TRIGGER IF EXISTS strata_users_updated_at ON users',
	`CREATE TRIGGER strata_users_updated_at BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION strata_touch_updated_at()`,
];

/** Copies the user's home workspace onto each credential row. Prefixed with CREATE. */
const CREDENTIAL_HOME_TENANT_FUNCTION = `FUNCTION strata_credential_home_tenant() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
    BEGIN
      SELECT tenant_id INTO NEW.owner_tenant_id FROM public.users WHERE id = NEW.user_id;
      IF NOT FOUND THEN
        RAISE foreign_key_violation USING MESSAGE = 'Credential user is missing or out of scope';
      END IF;
      RETURN NEW;
    END;
    $$`;

function credentialHomeTenantSql(table: string): string[] {
	return [
		`ALTER TABLE ${table} ADD COLUMN owner_tenant_id INTEGER NOT NULL`,
		`ALTER TABLE ${table} ADD CONSTRAINT ${table}_home_user FOREIGN KEY (owner_tenant_id, user_id)
    REFERENCES users (tenant_id, id) ON UPDATE CASCADE ON DELETE CASCADE`,
		`CREATE TRIGGER strata_credential_home_tenant BEFORE INSERT OR UPDATE OF user_id ON ${table}
    FOR EACH ROW EXECUTE FUNCTION strata_credential_home_tenant()`,
		`CREATE INDEX idx_${table}_owner_tenant ON ${table}(owner_tenant_id)`,
		`CREATE INDEX IF NOT EXISTS idx_${table}_identifier ON ${table}((user_id::text))`,
		enableUserOwnedRlsSql(table, 'user_id', 'owner_tenant_id'),
	];
}

function starterSchemaStatements(plan: StarterFeaturePlan): string[] {
	const d = SQL_COLUMNS;

	const userReference = plan.decisions.rls ? '' : ' REFERENCES users(id) ON DELETE CASCADE';

	const statements: string[] = [];

	const mfaOn = plan.decisions.mfa;

	const payloadType = 'JSONB NOT NULL';

	statements.push(`CREATE TABLE IF NOT EXISTS failed_job (
    id ${d.id},
    job_name ${d.keyText} NOT NULL,
    job_id ${d.text} NOT NULL,
    handoff ${d.text},
    delivery_key ${d.text} UNIQUE,
    payload ${payloadType},
    exception ${d.text} NOT NULL,
    failed_at ${d.timestamp}
  )`);
	statements.push('CREATE INDEX IF NOT EXISTS idx_failed_job_failed_at ON failed_job (failed_at)');

	statements.push(...auditLogStatements(false));

	if (plan.decisions.schemaTenants) {
		statements.push(tenantTable());

		if (!plan.decisions.rls) {
			// SCIM uses the non-tenant runtime's built-in default identity.
			statements.push("INSERT INTO tenant (slug) VALUES ('default') ON CONFLICT (slug) DO NOTHING");
		}
	}

	const tenantColumn = plan.decisions.schemaTenants
		? '\n    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE NO ACTION,'
		: '';

	const mfaColumns = mfaOn
		? `\n    mfa_secret ${d.text},\n    mfa_enabled ${d.bool},\n    mfa_recovery_codes ${d.text},\n    mfa_last_totp_step BIGINT,`
		: '';

	statements.push(`CREATE TABLE IF NOT EXISTS users (
    id ${d.id},
    name ${d.text} NOT NULL,
    email ${d.keyText} NOT NULL UNIQUE,
    email_lookup ${d.keyText} NOT NULL UNIQUE,
    password ${d.text} NOT NULL,
    is_admin ${d.bool},${tenantColumn}${mfaColumns}
    session_valid_after ${d.timestampNull},
    email_verified_at ${d.timestampNull},
    created_at ${d.timestamp},
    updated_at ${d.timestamp}
  )`);
	statements.push(...USERS_UPDATED_AT_TRIGGER);
	statements.push(`CREATE TABLE IF NOT EXISTS auth_one_time_tokens (
    id ${d.id},
    purpose ${d.keyText} NOT NULL,
    user_id INTEGER NOT NULL${userReference},
    token_hash ${d.keyText} NOT NULL UNIQUE,
    expires_at ${d.timestamp},
    consumed_at ${d.timestampNull}
  )`);

	if (plan.decisions.cookie) {
		statements.push(`CREATE TABLE IF NOT EXISTS sessions (
    id ${d.keyText} PRIMARY KEY,
    user_id INTEGER NOT NULL${userReference},
    expires_at ${d.timestamp},
    user_agent ${d.text},
    ip_address ${d.text},
    last_active_at ${d.timestamp},
    created_at ${d.timestamp}
  )`);
	}

	if (plan.decisions.saml) {
		statements.push(samlTable(), ...samlRequests());
	}

	if (plan.decisions.token) {
		statements.push(tokenTable(plan));
	}

	const rlsOn = plan.decisions.rls;

	if (rlsOn) {
		statements.push(
			'CREATE INDEX IF NOT EXISTS idx_audit_log_tenant_id ON audit_log(tenant_id,id)',
		);
		const rlsTables = ['audit_log', 'users'];

		const userOwnedTables: string[] = ['auth_one_time_tokens'];

		statements.push(
			'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_id ON users(tenant_id,id)',
			'CREATE INDEX IF NOT EXISTS idx_users_identifier ON users((id::text))',
			`CREATE ${CREDENTIAL_HOME_TENANT_FUNCTION}`,
		);

		if (plan.decisions.cookie) {
			userOwnedTables.push('sessions');
		}

		if (plan.decisions.token) {
			rlsTables.push('api_tokens');
		}

		statements.push(generatedRlsBootstrapSql(rlsTables).trim());

		for (const table of userOwnedTables) {
			statements.push(...credentialHomeTenantSql(table));
		}

		statements.push(
			`CREATE TABLE IF NOT EXISTS workspace_memberships (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('invited', 'active', 'suspended')),
    PRIMARY KEY (tenant_id, user_id)
  )`,
			"COMMENT ON CONSTRAINT workspace_memberships_user_id_fkey ON workspace_memberships IS 'strata:cross-domain'",
			'CREATE INDEX IF NOT EXISTS workspace_memberships_user ON workspace_memberships (user_id, tenant_id)',
			'ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY',
			'ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY',
			'DROP POLICY IF EXISTS workspace_tenant ON workspace_memberships',
			'DROP POLICY IF EXISTS workspace_account ON workspace_memberships',
			'DROP POLICY IF EXISTS workspace_registration ON workspace_memberships',
			`CREATE POLICY workspace_tenant ON workspace_memberships
    USING (tenant_id = app_current_tenant_id())
    WITH CHECK (tenant_id = app_current_tenant_id())`,
			`CREATE POLICY workspace_account ON workspace_memberships FOR SELECT
    USING (user_id::text = app_bypass_identifier())`,
			`CREATE POLICY workspace_registration ON workspace_memberships FOR INSERT
    WITH CHECK (role = 'member' AND status = 'invited' AND EXISTS (
      SELECT 1 FROM users u WHERE u.id = workspace_memberships.user_id
      AND u.tenant_id = workspace_memberships.tenant_id
      AND u.email_lookup = app_bypass_identifier()
    ))`,
			...workspaceInvitationSql(),
		);

		if (plan.decisions.token) {
			statements.push(...tokenPolicies());
		}
	}

	if (plan.decisions.saml || plan.decisions.oidc) {
		statements.push(...enterpriseIdentityStatements(plan));
	}

	if (plan.decisions.scim) {
		if (!plan.decisions.rls) {
			statements.push('CREATE UNIQUE INDEX idx_users_tenant_id ON users (tenant_id, id)');
		}

		statements.push(...scimProfileStatements(plan));
	}

	return statements;
}

/**
 * Invitations name an email lookup, so the inviting workspace never reads other accounts.
 * The invited account, under its own identifier, sees only invitations for its own email.
 */
function workspaceInvitationSql(): string[] {
	const invitationMatches = `EXISTS (
      SELECT 1 FROM workspace_invitations i
      WHERE i.tenant_id = workspace_memberships.tenant_id AND i.role = workspace_memberships.role
        AND i.expires_at > clock_timestamp()
    )`;

	const ownEmail = `email_lookup = (
      SELECT u.email_lookup FROM users u WHERE u.id::text = app_bypass_identifier()
    )`;

	return [
		`CREATE TABLE IF NOT EXISTS workspace_invitations (
    id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    email_lookup TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, email_lookup)
  )`,
		`CREATE TABLE IF NOT EXISTS workspace_invitation_mail (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    email_lookup TEXT NOT NULL,
    sent_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, email_lookup)
  )`,
		`CREATE TABLE IF NOT EXISTS workspace_removals (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    removed_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, user_id)
  )`,
		"COMMENT ON CONSTRAINT workspace_removals_user_id_fkey ON workspace_removals IS 'strata:cross-domain'",
		...['workspace_invitations', 'workspace_invitation_mail', 'workspace_removals'].flatMap(
			(table) => [
				`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
				`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
				`DROP POLICY IF EXISTS workspace_tenant ON ${table}`,
				`CREATE POLICY workspace_tenant ON ${table}
    USING (tenant_id = app_current_tenant_id())
    WITH CHECK (tenant_id = app_current_tenant_id())`,
			],
		),
		`CREATE POLICY workspace_invitee ON workspace_invitations FOR SELECT
    USING (${ownEmail})`,
		`CREATE POLICY workspace_invitee_consumes ON workspace_invitations FOR DELETE
    USING (${ownEmail})`,
		`CREATE POLICY workspace_account ON workspace_removals FOR SELECT
    USING (user_id::text = app_bypass_identifier())`,
		`CREATE POLICY workspace_accept_new_invitation ON workspace_memberships FOR INSERT
    WITH CHECK (user_id::text = app_bypass_identifier() AND status = 'active' AND ${invitationMatches})`,
		`CREATE POLICY workspace_accept_invitation ON workspace_memberships FOR UPDATE
    USING (user_id::text = app_bypass_identifier() AND role = 'member' AND status = 'invited')
    WITH CHECK (user_id::text = app_bypass_identifier() AND status = 'active'
      AND (role = 'member' OR ${invitationMatches}))`,
	];
}

const passkeyTables = ['auth_passkey_challenges', 'auth_passkeys'];

function passkeyStatements(plan: StarterFeaturePlan) {
	return [
		'CREATE TABLE auth_passkeys (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, name VARCHAR(80) NOT NULL, public_key TEXT NOT NULL, counter BIGINT NOT NULL, device_type TEXT NOT NULL, backed_up BOOLEAN NOT NULL)',
		'CREATE INDEX auth_passkeys_owner ON auth_passkeys(user_id)',
		'CREATE TABLE auth_passkey_challenges (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, purpose TEXT NOT NULL, workspace TEXT NOT NULL, auth_version INTEGER NOT NULL, challenge TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (user_id,purpose))',
		...(plan.decisions.rls
			? passkeyTables.flatMap((table) => [
					`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
					`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
					`CREATE POLICY ${table}_owner ON ${table} USING (user_id::text = app_bypass_identifier()) WITH CHECK (user_id::text = app_bypass_identifier())`,
				])
			: []),
	];
}

function renderStarterSchemaMigration(plan: StarterFeaturePlan): string {
	const statements = [
		...starterSchemaStatements(plan),
		...(plan.layers.passkeys ? passkeyStatements(plan) : []),
	];

	const upCalls = statements
		.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`)
		.join('\n');

	const downCalls = [...(plan.layers.passkeys ? passkeyTables : []), ...dropTables(plan)]
		.map((table) => `    await db.unsafe("DROP TABLE IF EXISTS ${table} CASCADE");`)
		.join('\n');

	return `import type { Migration } from "@getstrata/core/database/migrations/types";

const migration: Migration = {
  name: "0001_starter_schema",

  async up(db) {
${upCalls}
  },

  async down(db) {
${downCalls}
    await db.unsafe("DROP FUNCTION IF EXISTS strata_touch_updated_at()");${plan.decisions.tenantUsers ? '\n    await db.unsafe("DROP FUNCTION IF EXISTS strata_credential_home_tenant()");' : ''}
  },
};

export default migration;
`;
}

/** The development-only demo seed: `bun run db:seed:demo` or `strata migrate --seed`. */
function renderSeedTs(plan: StarterFeaturePlan): string {
	const verifyOn = plan.decisions.emailVerification;

	const rlsOn = plan.decisions.rls;

	const imports = `import { createFieldEncryptionCodec } from "@getstrata/core/crypto/fieldEncryption";
import { createUserFactory } from "./factories/UserFactory.ts";
import { accounts } from "../bootstrap/authDirectory.ts";
import { User } from "../models/User.ts";
`;

	const tenant = plan.decisions.schemaTenants
		? `
    const [homeTenant] = await selected.execute<{ id: number }>({
      text: "SELECT id FROM tenant WHERE id = 1",
      params: [],
    });

    if (!homeTenant) {
      throw new Error("Default workspace is unavailable. Run bun strata migrate first.");
    }
`
		: '';

	const users = `
    const users = selected.model(User);

    const email = "demo@example.com";

    const { emailColumns, emailWhere } = accounts.bindEmails(createFieldEncryptionCodec(environment));

    if (await users.where(emailWhere(email)).first()) {
      return false;
    }

    const factory = await createUserFactory("StrataDemo!ChangeMe", ${plan.decisions.schemaTenants ? 'homeTenant.id, ' : ''}values => users.create({}, values), emailColumns);

    ${rlsOn ? 'const demo = ' : ''}await factory.create({ name: "Demo User", email, is_admin: false${verifyOn ? ', email_verified_at: selected.dialect.timestampValue(new Date())' : ''} });${
			rlsOn
				? `

    await selected.execute({
      text: "INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')",
      params: [homeTenant.id, demo.id],
    });`
				: ''
		}

    return true;`;

	// Seeders use the application’s registered models, including their observers.
	const applicationImports = rlsOn
		? `import { bootstrapApp } from "../bootstrap/createApp.ts";
import { type LivePostgresRole, POSTGRES_RUNTIME_ROLE_SQL } from "@getstrata/core/tenant/enableTenantRls";
import { assertRlsLiveDatabaseRole } from "@getstrata/bootstrap/secretsGuard";
`
		: `import { bootstrapApp } from "../bootstrap/createApp.ts";
`;

	const openApplication = `  const app = await bootstrapApp({ migrate: false, mode: "command", environment });`;

	const invocation = rlsOn
		? `    await app.invoke({kind:"command",actor:{kind:"system",policy:"starter-demo-seed-role"}}, async ({database}) => {
      await assertRlsLiveDatabaseRole(environment, async () => {
        const rows = await database.execute<LivePostgresRole>({text:POSTGRES_RUNTIME_ROLE_SQL,params:[]});

        return rows[0] ?? null;
      });
    });

    const invoke = app.operations;

    if (!invoke) {
      throw new Error("RLS demo seeding requires OPERATIONS_DATABASE_URL with a separately validated operations role.");
    }`
		: `    const invoke = app.invoke;`;

	return `${imports}${applicationImports}
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { isProductionEnv } from "@getstrata/core/runtime/appEnv";
import { databaseEnvironment } from "../bootstrap/database.ts";

/** An explicit development-only command owns its own canonical Application. */
export async function seed(input: Readonly<Record<string, string | undefined>> = process.env) {
  const environment = databaseEnvironment(input);

  if (isProductionEnv(environment)) {
    throw new Error("Demo seeding is disabled in production and staging.");
  }

${openApplication}

  try {
${invocation}

    const created = await invoke({kind:"command",actor:{kind:"system",policy:"starter-demo-seed"}}, ({database}) => {
      const writeSeed = async (selected: DatabaseSession | TransactionSession) => {${tenant}${users}
      };

      return database.transaction(writeSeed);
    });

    console.log(created ? "Created demo@example.com." : "Skipped demo seed because demo@example.com already exists.");
  } finally {
    await app.application.stop();
  }
}

if (import.meta.main) {
  try {
    await seed();
  } catch (error) {
    // One line, like the strata CLI; --verbose prints the error with its causes and stack.
    console.error(
      process.argv.includes("--verbose")
        ? error
        : error instanceof Error
          ? error.message
          : String(error),
    );
    process.exitCode = 1;
  }
}
`;
}

function dropTables(plan: StarterFeaturePlan): string[] {
	const ordered: string[] = ['failed_job', 'audit_log'];

	if (plan.decisions.token) {
		ordered.push('api_tokens');
	}

	if (plan.decisions.cookie) {
		ordered.push('sessions');
	}

	if (plan.decisions.saml) {
		ordered.push('auth_saml_requests', 'auth_saml_assertions');
	}

	if (plan.decisions.saml || plan.decisions.oidc) {
		ordered.push('auth_external_identities');
	}

	if (plan.decisions.scim) {
		ordered.push('auth_scim_profiles');
	}

	ordered.push('auth_one_time_tokens');

	if (plan.decisions.rls) {
		ordered.push(
			'workspace_invitations',
			'workspace_invitation_mail',
			'workspace_removals',
			'workspace_memberships',
		);
	}

	ordered.push('users');

	if (plan.decisions.schemaTenants) {
		ordered.push('tenant');
	}

	return ordered;
}

function renderAccountStateMigration(plan: StarterFeaturePlan): string {
	return `import { createAccountStateMigration } from "@getstrata/core/auth/accountStateMigration";

export default createAccountStateMigration("0006_account_state", { sessions: ${plan.decisions.cookie} });
`;
}

function credentialIndexes(tables: readonly string[]) {
	const indexes = tables.flatMap((table) => [
		{ name: `idx_${table}_user_id`, table, columns: 'user_id' },
		{ name: `idx_${table}_expiry`, table, columns: 'expires_at, id' },
	]);

	const statements = indexes.map(({ name, table, columns }) => {
		const predicate = columns === 'user_id' ? '' : ' WHERE expires_at IS NOT NULL';

		const sql = `CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${columns})${predicate}`;

		return sql;
	});

	return { indexes, statements };
}

function renderAuthCredentialIndexesMigration(plan: StarterFeaturePlan): string {
	const { indexes, statements } = credentialIndexes(starterCredentialTables(plan));

	const upCalls = statements.map((sql) => `    await db.unsafe(${JSON.stringify(sql)});`);

	const downCalls = indexes
		.toReversed()
		.map(({ name }) => `    await db.unsafe("DROP INDEX IF EXISTS ${name}");`);

	return `import type { Migration } from "@getstrata/core/database/migrations/types";

const migration: Migration = {
  name: "0008_auth_credential_indexes",
  async up(db) {
${upCalls.join('\n')}
  },
  async down(db) {
${downCalls.join('\n')}
  },
};

export default migration;
`;
}

/** Append changes only. Installed projects may already have applied their starter migrations. */
function renderCapabilityMigration(before: StarterFeaturePlan, after: StarterFeaturePlan) {
	const up: string[] = [];

	const down: string[] = [];

	if (after.layers.passkeys && !before.layers.passkeys) {
		up.push(...passkeyStatements(after));
		down.push(...passkeyTables.map((table) => `DROP TABLE ${table}`));
	}

	if (after.decisions.token && !before.decisions.token) {
		up.push(tokenTable(after));

		if (after.decisions.rls) {
			up.push(enableTenantRlsSql('api_tokens'), ...tokenPolicies());
		}

		up.push(...credentialIndexes(['api_tokens']).statements);
		down.push('DROP TABLE api_tokens');
	}

	if (after.decisions.saml && !before.decisions.saml) {
		up.push(samlTable(), ...samlRequests());
		down.push('DROP TABLE auth_saml_requests', 'DROP TABLE auth_saml_assertions');
	}

	if (after.decisions.schemaTenants && !before.decisions.schemaTenants) {
		up.push(
			tenantTable(),
			'ALTER TABLE users ADD COLUMN tenant_id INTEGER REFERENCES tenant(id) ON DELETE NO ACTION',
			"WITH home AS (INSERT INTO tenant (slug) VALUES ('default') RETURNING id) UPDATE users SET tenant_id = (SELECT id FROM home)",
			'ALTER TABLE users ALTER COLUMN tenant_id SET NOT NULL',
		);
		down.push('ALTER TABLE users DROP COLUMN tenant_id', 'DROP TABLE tenant');
	}

	if (
		(after.decisions.oidc || after.decisions.saml) &&
		!before.decisions.oidc &&
		!before.decisions.saml
	) {
		up.push(...enterpriseIdentityStatements(after));
		down.push('DROP TABLE auth_external_identities');
	}

	if (after.decisions.scim && !before.decisions.scim) {
		if (!after.decisions.rls) {
			up.push('CREATE UNIQUE INDEX idx_users_tenant_id ON users (tenant_id, id)');
		}

		up.push(...scimProfileStatements(after));
		down.unshift(
			'DROP TABLE auth_scim_profiles',
			...(!after.decisions.rls ? ['DROP INDEX idx_users_tenant_id'] : []),
		);
	}

	if (!up.length) {
		return;
	}

	// An existing table belongs to the application. Fail before claiming ownership of it.
	const calls = (statements: string[]) =>
		statements
			.map(
				(sql) =>
					`    await db.unsafe(${JSON.stringify(sql.replace('CREATE TABLE IF NOT EXISTS ', 'CREATE TABLE '))});`,
			)
			.join('\n');

	return (
		name: string,
	) => `import type { Migration } from "@getstrata/core/database/migrations/types";

export default {
  name: ${JSON.stringify(name)},
  async up(db) {
${calls(up)}
  },
  async down(db) {
${calls(down)}
  },
} satisfies Migration;
`;
}

function renderOutboxMigration(plan: StarterFeaturePlan): string {
	const rls = plan.decisions.rls;

	return `import { createOutboxMigration } from "@getstrata/core/events/outbox";

export default createOutboxMigration("0005_outbox", { rls: ${rls} });
`;
}

export {
	SQL_COLUMNS,
	renderAccountStateMigration,
	renderAuthCredentialIndexesMigration,
	renderCapabilityMigration,
	renderOutboxMigration,
	renderSeedTs,
	renderStarterSchemaMigration,
};
