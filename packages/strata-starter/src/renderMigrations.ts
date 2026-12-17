import { auditLogStatements } from '../../../src/core/audit/auditSchema.ts';
import {
	enableTenantRlsSql,
	enableUserOwnedRlsSql,
	generatedRlsBootstrapSql,
} from '../../../src/core/tenant/enableTenantRls.ts';

import { starterCredentialTables, type StarterFeaturePlan } from './featurePlan.ts';

const ENSURE_IMPORT = `import { ensureAppDatabase } from "../bootstrap/ensureDatabase.ts";\n`;

function ensureCall(provision = true): string {
	return `\n  await ensureAppDatabase({ provision: ${provision}, environment });\n\n`;
}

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

function tokenTable(plan: StarterFeaturePlan): string {
	const d = SQL_COLUMNS;

	return `CREATE TABLE IF NOT EXISTS api_tokens (
    id ${d.id},
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,${plan.decisions.rls ? '\n    tenant_id INTEGER NOT NULL REFERENCES tenant(id),' : ''}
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
    slug ${d.keyText} NOT NULL UNIQUE
  )`;
}

function tokenPolicies(): string[] {
	return [
		'CREATE INDEX IF NOT EXISTS idx_api_tokens_tenant_id ON api_tokens(tenant_id,user_id)',
		'CREATE INDEX IF NOT EXISTS idx_api_tokens_identifier ON api_tokens((user_id::text))',
		'DROP POLICY IF EXISTS token_owner ON api_tokens',
		`CREATE POLICY token_owner ON api_tokens
    USING (token_hash = app_bypass_identifier() OR user_id::text = app_bypass_identifier())
    WITH CHECK (user_id::text = app_bypass_identifier())`,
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
    job_id ${d.text},
    handoff ${d.text},
    delivery_key ${d.text} UNIQUE,
    payload ${payloadType},
    exception ${d.text} NOT NULL,
    failed_at ${d.timestamp}
  )`);

	statements.push(...auditLogStatements(false, 'integer'));

	if (plan.decisions.schemaTenants) {
		statements.push(tenantTable());

		if (!plan.decisions.rls) {
			// SCIM uses the non-tenant runtime's built-in default identity.
			statements.push("INSERT INTO tenant (slug) VALUES ('default') ON CONFLICT (slug) DO NOTHING");
		}
	}

	if (plan.decisions.users) {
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
	}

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

		statements.push(
			'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
		);
	}

	if (plan.decisions.saml) {
		statements.push(samlTable());
	}

	if (plan.decisions.token) {
		statements.push(tokenTable(plan));
	}

	const rlsOn = plan.decisions.rls;

	if (rlsOn) {
		statements.push(
			'CREATE INDEX IF NOT EXISTS idx_audit_log_tenant_id ON audit_log(tenant_id,id)',
		);
		const rlsTables = ['audit_log', ...(plan.decisions.users ? ['users'] : [])];

		const userOwnedTables: string[] = [];

		if (plan.decisions.users) {
			statements.push(
				'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_id ON users(tenant_id,id)',
				'CREATE INDEX IF NOT EXISTS idx_users_identifier ON users((id::text))',
				`CREATE ${CREDENTIAL_HOME_TENANT_FUNCTION}`,
			);
			userOwnedTables.push('auth_one_time_tokens');
		}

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

		if (plan.decisions.users) {
			statements.push(
				`CREATE TABLE IF NOT EXISTS workspace_memberships (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('invited', 'active', 'suspended')),
    PRIMARY KEY (tenant_id, user_id)
  )`,
				'CREATE INDEX IF NOT EXISTS workspace_memberships_user ON workspace_memberships (user_id, tenant_id)',
				'ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY',
				'ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY',
				'DROP POLICY IF EXISTS workspace_tenant ON workspace_memberships',
				'DROP POLICY IF EXISTS workspace_account ON workspace_memberships',
				'DROP POLICY IF EXISTS workspace_initial ON workspace_memberships',
				`CREATE POLICY workspace_tenant ON workspace_memberships
    USING (tenant_id = app_current_tenant_id())
    WITH CHECK (tenant_id = app_current_tenant_id())`,
				`CREATE POLICY workspace_account ON workspace_memberships FOR SELECT
    USING (user_id::text = app_bypass_identifier())`,
				`CREATE POLICY workspace_initial ON workspace_memberships FOR INSERT
    WITH CHECK (role = 'member' AND status = 'active' AND EXISTS (
      SELECT 1 FROM users u WHERE u.id = workspace_memberships.user_id
      AND u.tenant_id = workspace_memberships.tenant_id
      AND u.email_lookup = app_bypass_identifier()
    ))`,
				`CREATE OR REPLACE FUNCTION strata_initial_membership() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
      VALUES (NEW.tenant_id, NEW.id, 'member', 'active');
      RETURN NEW;
    END;
    $$`,
				'DROP TRIGGER IF EXISTS strata_initial_membership ON users',
				`CREATE TRIGGER strata_initial_membership AFTER INSERT ON users
    FOR EACH ROW EXECUTE FUNCTION strata_initial_membership()`,
			);

			if (plan.decisions.token) {
				statements.push(...tokenPolicies());
			}
		}
	}

	return statements;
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
${downCalls}${plan.decisions.users ? '\n    await db.unsafe("DROP FUNCTION IF EXISTS strata_touch_updated_at()");' : ''}${plan.decisions.tenantUsers ? '\n    await db.unsafe("DROP FUNCTION IF EXISTS strata_initial_membership()");\n    await db.unsafe("DROP FUNCTION IF EXISTS strata_credential_home_tenant()");' : ''}
  },
};

export default migration;
`;
}

function renderMigrationRuntimeTs(plan: StarterFeaturePlan): string {
	return `import { join } from "node:path";
import { loadMigrationsFromDirectory } from "@getstrata/core/database/migrations";
import type { MigrationDatabase } from "@getstrata/core/database/migrations/types";
import { withMigrationDatabase as runMigrationDatabase } from "@getstrata/bootstrap/databaseCommands";
import { databaseOptions, databaseEnvironment } from "../bootstrap/database.ts";

export function loadStarterMigrations() {
  return loadMigrationsFromDirectory(join(import.meta.dir, "migrations"));
}

export function withMigrationDatabase<T>(operation: (db: MigrationDatabase) => Promise<T>, controls: { grantRuntimePrivileges?: boolean; environment?: Readonly<Record<string, string | undefined>> } = {}): Promise<T> {
  const environment = { ...databaseEnvironment(controls.environment ?? process.env), TENANCY_DRIVER: "${plan.layers.tenancy}" };

  return runMigrationDatabase(databaseOptions(environment), operation, { ...controls, environment });
}
`;
}

function renderMigrateTs(plan: StarterFeaturePlan): string {
	const usersOn = plan.decisions.users;

	const verifyOn = plan.decisions.emailVerification;

	const rlsOn = plan.decisions.rls;

	const imports = usersOn
		? `import { createFieldEncryptionCodec } from "@getstrata/core/crypto/fieldEncryption";
import { createUserFactory } from "./factories/UserFactory.ts";
import { accounts } from "../bootstrap/authDirectory.ts";
import { User } from "../models/User.ts";
`
		: '';

	const tenant = plan.decisions.schemaTenants
		? `
    const [existingTenant] = await selected.execute<{id:number}>({text:"SELECT id FROM tenant ORDER BY id LIMIT 1",params:[]});

    const [homeTenant] = existingTenant ? [existingTenant] : await selected.execute<{id:number}>({
      text:"INSERT INTO tenant (slug) VALUES ('default') RETURNING id",
      params:[],
    });

    if (!homeTenant) {
      throw new Error("Demo seeding could not find a home workspace.");
    }`
		: '';

	const users = usersOn
		? `

    const users = selected.model(User);

    if ((await users.query().value("id")) === null) {
      // Demo accounts follow FEATURE_FIELD_ENCRYPTION like every other account write.
      const { emailColumns } = accounts.bindEmails(createFieldEncryptionCodec(environment));

      const factory = await createUserFactory("StrataDemo!ChangeMe", ${plan.decisions.schemaTenants ? 'homeTenant.id, ' : ''}async values => (await users.create(values)).toObject(), emailColumns);

      await factory.create({name:"Demo User",email:"demo@example.com",is_admin:false${verifyOn ? ',email_verified_at:selected.dialect.timestampValue(new Date())' : ''}});
      await factory.create({name:"Admin User",email:"admin@example.test",is_admin:true${verifyOn ? ',email_verified_at:selected.dialect.timestampValue(new Date())' : ''}});
    }`
		: '';

	const applicationImports = rlsOn
		? `import { bootstrapApp } from "../bootstrap/createApp.ts";
import { type LivePostgresRole, POSTGRES_RUNTIME_ROLE_SQL } from "@getstrata/core/tenant/enableTenantRls";
import { assertRlsLiveDatabaseRole } from "@getstrata/bootstrap/secretsGuard";
`
		: `import { createApplication } from "@getstrata/core/runtime/application";
import { createDatabaseBindings } from "@getstrata/core/database/bindings";
import { createPersistenceInvocation } from "@getstrata/bootstrap/persistenceInvocation";
`;

	const openApplication = rlsOn
		? `  const app = await bootstrapApp({ migrate: false, mode: "command", environment });`
		: `  const connection = databaseOptions(environment);

  const application = createApplication({providers:[],services:createDatabaseBindings({default:"main",connections:{main:connection},models:[${usersOn ? 'User' : ''}]})});

  await application.start();`;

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
		: `    const invoke = createPersistenceInvocation(application, "main");`;

	return `${imports}${ENSURE_IMPORT}${applicationImports}
import type { DatabaseSession, TransactionSession } from "@getstrata/core/database/session";
import { migrateDatabase } from "@getstrata/core/database/migrations";
import { isProductionEnv } from "@getstrata/core/runtime/appEnv";
import { ${rlsOn ? '' : 'databaseOptions, '}databaseEnvironment } from "../bootstrap/database.ts";
import { loadStarterMigrations, withMigrationDatabase } from "./migrationRuntime.ts";

/** An explicit development-only command owns its own canonical Application. */
export async function seed(input: Readonly<Record<string, string | undefined>> = process.env) {
  const environment = databaseEnvironment(input);

  if (isProductionEnv(environment)) {
    throw new Error("Demo seeding is disabled in production and staging.");
  }

${ensureCall()}${openApplication}${rlsOn ? '\n' : ''}
  try {
${invocation}

    await invoke({kind:"command",actor:{kind:"system",policy:"starter-demo-seed"}}, ({database}) => {
      const writeSeed = async (${usersOn || plan.decisions.schemaTenants ? 'selected' : '_selected'}: DatabaseSession | TransactionSession) => {${tenant}${users}
      };

      return database.transaction(writeSeed);
    });
  } finally {
    await ${rlsOn ? 'app.application' : 'application'}.stop();
  }
}

export async function migrate(input: Readonly<Record<string, string | undefined>> = process.env) {
  const environment = databaseEnvironment(input);
${ensureCall()}  return withMigrationDatabase(async (db) => {
    return migrateDatabase(db, await loadStarterMigrations(), {
      onMigration: (name) => console.log(\`Migrating \${name}...\`),
    });
  }, { environment });
}

if (import.meta.main) {
  const applied = await migrate();

  console.log(applied ? \`Applied \${applied} migration(s).\` : "No pending migrations.");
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
		ordered.push('auth_saml_assertions');
	}

	if (plan.decisions.users) {
		ordered.push('auth_one_time_tokens');

		if (plan.decisions.rls) {
			ordered.push('workspace_memberships');
		}

		ordered.push('users');
	}

	if (plan.decisions.schemaTenants) {
		ordered.push('tenant');
	}

	return ordered;
}

function renderFreshTs(): string {
	return `${ENSURE_IMPORT}import { isProductionEnv } from "@getstrata/core/runtime/appEnv";
import { freshDatabase } from "@getstrata/core/database/migrations";
import { loadStarterMigrations, withMigrationDatabase } from "./migrationRuntime.ts";
import { databaseEnvironment } from "../bootstrap/database.ts";

export async function fresh(input: Readonly<Record<string, string | undefined>> = process.env) {
  const environment = databaseEnvironment(input);

  if (isProductionEnv(environment)) {
    throw new Error("migrate:fresh is only available in development/test environments.");
  }

${ensureCall()}  await withMigrationDatabase(async (db) => {
    await freshDatabase(db, await loadStarterMigrations(), { destructive: true, environment });
  }, { environment });
}

if (import.meta.main) {
  await fresh();
  console.log("Database reset and migrated.");
  process.exit(0);
}
`;
}

function renderSeedTs(): string {
	return `import { seed } from "./migrate.ts";

export { seed };

if (import.meta.main) {
  await seed();
  console.log("Demo database seeded.");
}
`;
}

function renderStatusTs(): string {
	return `${ENSURE_IMPORT}import { getMigrationStatus } from "@getstrata/core/database/migrations";
import { loadStarterMigrations, withMigrationDatabase } from "./migrationRuntime.ts";
import { databaseEnvironment } from "../bootstrap/database.ts";

export async function status(input: Readonly<Record<string, string | undefined>> = process.env) {
  const environment = databaseEnvironment(input);
${ensureCall(false)}  const rows = await withMigrationDatabase(async (db) => {
    return getMigrationStatus(db, await loadStarterMigrations());
  }, { environment, grantRuntimePrivileges: false });

  console.log("Migrations:");
  for (const row of rows) {
    const batch = row.batch == null ? "" : \` (batch \${row.batch})\`;

    console.log(\`- [\${row.status}] \${row.name}\${batch}\`);
  }
}

if (import.meta.main) {
  await status();
  process.exit(0);
}
`;
}

function renderRollbackTs(): string {
	return `${ENSURE_IMPORT}import { rollbackDatabase } from "@getstrata/core/database/migrations";
import { effectiveAppEnv, isProductionEnv } from "@getstrata/core/runtime/appEnv";
import { loadStarterMigrations, withMigrationDatabase } from "./migrationRuntime.ts";
import { databaseEnvironment } from "../bootstrap/database.ts";

/** Outside local, development and test environments a rollback runs only with force. */
export async function rollback(
  input: Readonly<Record<string, string | undefined>> = process.env,
  options: { force?: boolean } = {},
) {
  const environment = databaseEnvironment(input);

  if (isProductionEnv(environment) && options.force !== true) {
    throw new Error(\`Rollback changes the database schema in the \${effectiveAppEnv(environment)} environment; pass --force to confirm.\`);
  }
${ensureCall(false)}  const rolledBack = await withMigrationDatabase(async (db) => {
    return rollbackDatabase(db, await loadStarterMigrations(), {
      onMigration: (name) => {
        console.log(\`Rolling back \${name}...\`);
      },
      onRolledBack: (name) => {
        console.log(\`Rolled back \${name}.\`);
      },
    });
  }, { environment });

  if (rolledBack === 0) {
    console.log("Nothing to roll back.");
  } else {
    console.log("Rolled back last migration batch.");
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);

  if (args.some((arg) => arg !== "--force")) {
    throw new Error("rollback.ts takes no arguments other than --force.");
  }

  await rollback(process.env, { force: args.includes("--force") });
  process.exit(0);
}
`;
}

function renderAccountStateMigration(plan: StarterFeaturePlan): string {
	return `import { createAccountStateMigration } from "@getstrata/core/auth/accountStateMigration";

export default createAccountStateMigration("0006_account_state", "pgsql", { sessions: ${plan.decisions.cookie} });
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
		up.push(samlTable());
		down.push('DROP TABLE auth_saml_assertions');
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

export default createOutboxMigration("0005_outbox", "pgsql", { rls: ${rls} });
`;
}

export {
	CREDENTIAL_HOME_TENANT_FUNCTION,
	USERS_UPDATED_AT_TRIGGER,
	credentialHomeTenantSql,
	SQL_COLUMNS,
	renderAccountStateMigration,
	renderAuthCredentialIndexesMigration,
	renderCapabilityMigration,
	renderFreshTs,
	renderMigrateTs,
	renderMigrationRuntimeTs,
	renderOutboxMigration,
	renderRollbackTs,
	renderSeedTs,
	renderStarterSchemaMigration,
	renderStatusTs,
};
