/**
 * The base account schema: every table the account features use, whatever an application
 * currently turns on, so enabling a capability in `defineAuth` never needs a migration.
 * The one exception is SCIM without tenancy: its workspace table and users column exist
 * only when the schema is written for it.
 */
import { whileTablesEmptySql } from '#core/database/migrations/runner';
import type { Migration } from '#core/database/migrations/types';
import {
	enableTenantRlsSql,
	enableUserOwnedRlsSql,
	generatedRlsBootstrapSql,
} from '#core/tenant/enableTenantRls';

import { WORKSPACES_PER_ACCOUNT } from '../workspaceCommands';

interface AccountSchemaMigrationOptions {
	/** The application uses `tenancy: 'rls'`: workspaces and forced row-level security. */
	readonly rls?: boolean;
	/** SCIM provisioning without tenancy. An RLS schema always carries its tables. */
	readonly scim?: boolean;
}

/** What a migration wrote, compared with the application's configuration before it runs. */
interface AccountSchemaMigration extends Migration {
	readonly accountSchema: { readonly rls?: boolean; readonly scim: boolean };
}

/** Keeps users.updated_at (SCIM meta.lastModified) current for every writer. */
const USERS_UPDATED_AT_TRIGGER: readonly string[] = [
	`CREATE FUNCTION strata_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
    BEGIN
      IF ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
        NEW.updated_at := NOW();
      END IF;
      RETURN NEW;
    END;
    $$`,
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
		`CREATE INDEX idx_${table}_identifier ON ${table}((user_id::text))`,
		enableUserOwnedRlsSql(table, 'user_id', 'owner_tenant_id'),
	];
}

function tokenPolicies(): string[] {
	return [
		'CREATE INDEX idx_api_tokens_tenant_id ON api_tokens(tenant_id,user_id)',
		'CREATE INDEX idx_api_tokens_identifier ON api_tokens((user_id::text))',
		`CREATE POLICY token_owner ON api_tokens
    USING (token_hash = app_bypass_identifier() OR user_id::text = app_bypass_identifier())
    WITH CHECK (user_id::text = app_bypass_identifier())`,
		`ALTER TABLE api_tokens ADD CONSTRAINT token_identity_has_no_abilities
    CHECK (tenant_id IS NOT NULL OR abilities::jsonb = '[]'::jsonb)`,
		`ALTER TABLE api_tokens ADD CONSTRAINT token_membership FOREIGN KEY (tenant_id, user_id)
    REFERENCES workspace_memberships (tenant_id, user_id) ON DELETE CASCADE`,
	];
}

/** The workspace the framework itself creates. */
export const LOCAL_WORKSPACE_SLUG = 'default';

const HOME_TENANT_INDEX = 'CREATE UNIQUE INDEX idx_users_tenant_id ON users(tenant_id,id)';

function homeTenantColumn(rls: boolean): string {
	return `    tenant_id INTEGER NOT NULL${rls ? '' : ' DEFAULT 1'} REFERENCES tenant(id) ON DELETE NO ACTION,\n`;
}

/** The workspace table; without tenancy it holds the one built-in workspace. */
function tenantStatements(rls: boolean): string[] {
	return [
		`CREATE TABLE tenant (
    id SERIAL PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'))
  )`,
		...(rls
			? []
			: [
					`INSERT INTO tenant (slug) VALUES ('${LOCAL_WORKSPACE_SLUG}') ON CONFLICT (slug) DO NOTHING`,
				]),
	];
}

function accountTables(rls: boolean, tenants: boolean): string[] {
	// Under RLS the credential tables take their user reference from the home tenant constraint.
	const userReference = rls ? '' : ' REFERENCES users(id) ON DELETE CASCADE';

	return [
		...(tenants ? tenantStatements(rls) : []),
		`CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    email_lookup TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    auth_version INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
${tenants ? homeTenantColumn(rls) : ''}    mfa_secret TEXT,
    mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    mfa_recovery_codes TEXT,
    mfa_last_totp_step BIGINT,
    session_valid_after TIMESTAMPTZ,
    email_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
		...USERS_UPDATED_AT_TRIGGER,
		...(tenants ? [HOME_TENANT_INDEX] : []),
		`CREATE TABLE auth_one_time_tokens (
    id SERIAL PRIMARY KEY,
    purpose TEXT NOT NULL,
    user_id INTEGER NOT NULL${userReference},
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    consumed_at TIMESTAMPTZ,
    email TEXT
  )`,
		`CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL${userReference},
    auth_version INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    user_agent TEXT,
    ip_address TEXT,
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
		`CREATE TABLE auth_saml_assertions (
    assertion_id TEXT PRIMARY KEY,
    consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
		`CREATE TABLE auth_saml_requests (
    request_key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`,
		'CREATE INDEX auth_saml_requests_expiry ON auth_saml_requests (expires_at)',
		`CREATE TABLE api_tokens (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
${rls ? '    tenant_id INTEGER REFERENCES tenant(id),\n' : ''}    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    abilities TEXT NOT NULL DEFAULT '[]',
    expires_at TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
	];
}

/**
 * The one write to `tenant` the runtime login can cause: a workspace and its owner's
 * membership, for an active account that owns fewer than the limit. It runs as the role that
 * migrated, under the same forced row-level security. Returns the id, 0 at the limit and NULL
 * when the slug is taken.
 */
function createWorkspaceFunction(): string[] {
	const signature = 'strata_create_workspace(new_slug text, owner_id integer)';

	return [
		`CREATE FUNCTION ${signature} RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DECLARE
    created integer;
    scope_tenant text := COALESCE(current_setting('app.tenant_id', true), '');
    scope_identifier text := COALESCE(current_setting('app.bypass_identifier', true), '');
  BEGIN
    IF length(new_slug) > 63 OR new_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' THEN
      RAISE EXCEPTION 'Invalid workspace slug.';
    END IF;
    -- One creation at a time per account, so that the count below holds.
    PERFORM pg_advisory_xact_lock(hashtext('strata_create_workspace'), owner_id);
    PERFORM set_config('app.bypass_identifier', owner_id::text, true);
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = owner_id AND is_active) THEN
      RAISE EXCEPTION 'No active account to own the workspace.';
    END IF;
    IF (SELECT count(*) FROM workspace_memberships WHERE user_id = owner_id AND role = 'owner')
      >= ${WORKSPACES_PER_ACCOUNT} THEN
      created := 0;
    ELSE
      INSERT INTO tenant (slug) VALUES (new_slug) ON CONFLICT (slug) DO NOTHING
        RETURNING id INTO created;
      IF created IS NOT NULL THEN
        PERFORM set_config('app.tenant_id', created::text, true);
        INSERT INTO workspace_memberships (tenant_id, user_id, role, status)
          VALUES (created, owner_id, 'owner', 'active');
      END IF;
    END IF;
    PERFORM set_config('app.tenant_id', scope_tenant, true);
    PERFORM set_config('app.bypass_identifier', scope_identifier, true);
    RETURN created;
  END
  $$`,
		// The runtime grants give it back to the runtime role alone.
		'REVOKE ALL ON FUNCTION strata_create_workspace(text, integer) FROM PUBLIC',
	];
}

/**
 * The members of the current workspace with their accounts. Row-level security shows an account
 * of another home workspace only to a query that names it, so this names each member in turn,
 * inside the server: the caller sends one statement, and identity queries are unchanged.
 */
function workspaceMembersFunction(): string[] {
	const signature = 'strata_workspace_members()';

	return [
		`CREATE FUNCTION ${signature}
    RETURNS TABLE (user_id integer, name text, email text, role text, status text, active boolean)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DECLARE
    membership record;
    scope_identifier text := COALESCE(current_setting('app.bypass_identifier', true), '');
  BEGIN
    FOR membership IN
      SELECT m.user_id, m.role, m.status FROM workspace_memberships m
      WHERE m.tenant_id = app_current_tenant_id()
    LOOP
      PERFORM set_config('app.bypass_identifier', membership.user_id::text, true);
      RETURN QUERY SELECT u.id, u.name, u.email, membership.role, membership.status, u.is_active
        FROM users u WHERE u.id = membership.user_id;
    END LOOP;
    PERFORM set_config('app.bypass_identifier', scope_identifier, true);
  END
  $$`,
		// The runtime grants give it back to the runtime role alone.
		`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`,
	];
}

function workspaceStatements(): string[] {
	return [
		'CREATE INDEX idx_users_identifier ON users((id::text))',
		`CREATE ${CREDENTIAL_HOME_TENANT_FUNCTION}`,
		generatedRlsBootstrapSql(['users', 'api_tokens']).trim(),
		...credentialHomeTenantSql('auth_one_time_tokens'),
		...credentialHomeTenantSql('sessions'),
		`CREATE TABLE workspace_memberships (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('invited', 'active', 'suspended')),
    PRIMARY KEY (tenant_id, user_id)
  )`,
		'CREATE INDEX workspace_memberships_user ON workspace_memberships (user_id, tenant_id)',
		'ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY',
		'ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY',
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
		...tokenPolicies(),
		...createWorkspaceFunction(),
		...workspaceMembersFunction(),
	];
}

function enterpriseIdentityStatements(rls: boolean): string[] {
	return [
		`CREATE TABLE auth_external_identities (
    binding_key TEXT PRIMARY KEY CHECK (binding_key ~ '^sso:[0-9a-f]{64}$'),
    provider_key TEXT NOT NULL CHECK (provider_key ~ '^[0-9a-f]{64}$'),
    workspace_id INTEGER NOT NULL CHECK (workspace_id > 0)${rls ? ' REFERENCES tenant(id) ON DELETE CASCADE' : ''},
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE (workspace_id, user_id, provider_key)
  )`,
		'CREATE INDEX auth_external_identities_user ON auth_external_identities (user_id)',
		...(rls
			? [
					'ALTER TABLE auth_external_identities ENABLE ROW LEVEL SECURITY',
					'ALTER TABLE auth_external_identities FORCE ROW LEVEL SECURITY',
					'CREATE POLICY external_identity_binding ON auth_external_identities USING (binding_key = (SELECT app_bypass_identifier())) WITH CHECK (binding_key = (SELECT app_bypass_identifier()))',
				]
			: []),
	];
}

function scimProfileStatements(rls: boolean): string[] {
	return [
		`CREATE TABLE auth_scim_profiles (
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
		...(rls ? [enableTenantRlsSql('auth_scim_profiles')] : []),
	];
}

const passkeyTables = ['auth_passkey_challenges', 'auth_passkeys'];

function passkeyStatements(rls: boolean): string[] {
	return [
		'CREATE TABLE auth_passkeys (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, name VARCHAR(80) NOT NULL, public_key TEXT NOT NULL, counter BIGINT NOT NULL, device_type TEXT NOT NULL, backed_up BOOLEAN NOT NULL)',
		'CREATE INDEX auth_passkeys_owner ON auth_passkeys(user_id)',
		// The id is the hash of the challenge. A sign-in asked for an unknown address has no owner.
		'CREATE TABLE auth_passkey_challenges (id TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, purpose TEXT NOT NULL, workspace TEXT NOT NULL, auth_version INTEGER NOT NULL, expires_at TIMESTAMPTZ NOT NULL)',
		...(rls
			? passkeyTables
					.flatMap((table) => [
						`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
						`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
						`CREATE POLICY ${table}_owner ON ${table} USING (user_id::text = app_bypass_identifier()) WITH CHECK (user_id::text = app_bypass_identifier())`,
					])
					.concat(
						'CREATE POLICY auth_passkey_challenges_unowned ON auth_passkey_challenges FOR INSERT WITH CHECK (user_id IS NULL)',
					)
			: []),
	];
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
		`CREATE TABLE workspace_invitations (
    id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    email_lookup TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    mailed_at TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, email_lookup)
  )`,
		`CREATE TABLE workspace_removals (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    removed_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, user_id)
  )`,
		...['workspace_invitations', 'workspace_removals'].flatMap((table) => [
			`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
			`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
			`CREATE POLICY workspace_tenant ON ${table}
    USING (tenant_id = app_current_tenant_id())
    WITH CHECK (tenant_id = app_current_tenant_id())`,
		]),
		`CREATE POLICY workspace_invitee ON workspace_invitations FOR SELECT
    USING (${ownEmail})`,
		// A signed link names its invitation; a sign-in names the address it was given.
		`CREATE POLICY workspace_invitation_named ON workspace_invitations FOR SELECT
    USING (id::text = app_bypass_identifier() OR email_lookup = app_bypass_identifier())`,
		// The invited account can end its invitation and never reopen it.
		`CREATE POLICY workspace_invitee_ends ON workspace_invitations FOR UPDATE
    USING (${ownEmail}) WITH CHECK (${ownEmail} AND expires_at <= clock_timestamp())`,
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

function credentialIndexes(): string[] {
	const expiring = ['auth_one_time_tokens', 'sessions', 'api_tokens', 'auth_passkey_challenges'];

	return expiring.flatMap((table) => [
		`CREATE INDEX idx_${table}_user_id ON ${table} (user_id)`,
		`CREATE INDEX idx_${table}_expiry ON ${table} (expires_at, id) WHERE expires_at IS NOT NULL`,
	]);
}

function schemaStatements(rls: boolean, tenants: boolean): string[] {
	return [
		...accountTables(rls, tenants),
		...(rls ? workspaceStatements() : []),
		...enterpriseIdentityStatements(rls),
		...(tenants ? scimProfileStatements(rls) : []),
		...passkeyStatements(rls),
		...credentialIndexes(),
		// The one-row claim that serializes `auth:provision-admin`.
		`CREATE TABLE initial_admin_provisioning (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    provisioned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
	];
}

/** Every table of the schema. */
function schemaTables(rls: boolean, tenants: boolean): string[] {
	return [
		'initial_admin_provisioning',
		'auth_passkey_challenges',
		'auth_passkeys',
		...(tenants ? ['auth_scim_profiles'] : []),
		'auth_external_identities',
		'auth_saml_requests',
		'auth_saml_assertions',
		'api_tokens',
		'sessions',
		'auth_one_time_tokens',
		...(rls ? ['workspace_invitations', 'workspace_removals', 'workspace_memberships'] : []),
		'users',
		...(tenants ? ['tenant'] : []),
	];
}

export function createAccountSchemaMigration(
	name: string,
	options: AccountSchemaMigrationOptions = {},
): AccountSchemaMigration {
	const rls = options.rls === true;

	const tenants = rls || options.scim === true;

	return {
		name,
		accountSchema: Object.freeze({ rls, scim: tenants }),
		async up(db) {
			for (const statement of schemaStatements(rls, tenants)) {
				await db.unsafe(statement);
			}
		},
		async down(db, context) {
			const drops = [
				// In one statement: policies of these tables refer to one another.
				`DROP TABLE ${schemaTables(rls, tenants).join(', ')}`,
				'DROP FUNCTION strata_touch_updated_at()',
				...(rls
					? [
							'DROP FUNCTION strata_credential_home_tenant()',
							'DROP FUNCTION strata_create_workspace(text, integer)',
							'DROP FUNCTION strata_workspace_members()',
						]
					: []),
			];

			if (context?.operation === 'fresh') {
				for (const statement of drops) {
					await db.unsafe(statement);
				}

				return;
			}

			// Without row-level security the one workspace is the migration's own row. With it, the
			// local workspace `migrate` creates does not count either.
			await db.unsafe(
				whileTablesEmptySql({
					tables: [
						'users',
						'initial_admin_provisioning',
						...(rls ? [{ name: 'tenant', holding: `slug <> '${LOCAL_WORKSPACE_SLUG}'` }] : []),
					],
					message: `Cannot roll back the account schema while it holds users${rls ? ', workspaces' : ''} or a provisioning claim.`,
					statements: drops,
				}),
			);
		},
	};
}

/**
 * SCIM for an application without tenancy whose account schema was written without it: the
 * built-in workspace, the users column and the provisioning profiles.
 */
export function createScimSchemaMigration(name: string): AccountSchemaMigration {
	return {
		name,
		accountSchema: Object.freeze({ scim: true }),
		async up(db) {
			for (const statement of [
				...tenantStatements(false),
				`ALTER TABLE users ADD COLUMN ${homeTenantColumn(false).trim().slice(0, -1)}`,
				HOME_TENANT_INDEX,
				...scimProfileStatements(false),
			]) {
				await db.unsafe(statement);
			}
		},
		async down(db, context) {
			const drops = [
				'DROP TABLE auth_scim_profiles',
				'ALTER TABLE users DROP COLUMN tenant_id',
				'DROP TABLE tenant',
			];

			if (context?.operation === 'fresh') {
				for (const statement of drops) {
					await db.unsafe(statement);
				}

				return;
			}

			await db.unsafe(
				whileTablesEmptySql({
					tables: ['auth_scim_profiles'],
					message: 'Cannot roll back the SCIM schema while it holds provisioned profiles.',
					statements: drops,
				}),
			);
		},
	};
}
