/**
 * The base account schema: every table the account features use, whatever an application
 * currently turns on, so enabling a capability in `defineAuth` never needs a migration.
 */
import { whileTablesEmptySql } from '#core/database/migrations/runner';
import type { Migration } from '#core/database/migrations/types';
import { enableWorkspaceRlsSql, RLS_HELPER_SQL } from '#core/workspace/enableWorkspaceRls';

import { WORKSPACES_PER_ACCOUNT } from '../workspaceCommands';

interface AccountSchemaMigrationOptions {
	/** The application has workspaces: their tables and forced row-level security. */
	readonly rls?: boolean;
}

/** What a migration wrote, compared with the application's configuration before it runs. */
interface AccountSchemaMigration extends Migration {
	readonly accountSchema: { readonly rls: boolean };
}

function forceRowSecurity(table: string): string[] {
	return [
		`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
		`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
	];
}

/**
 * Keeps users.updated_at (SCIM meta.lastModified) current for every writer. A membership is no
 * change of the account.
 */
function updatedAtTrigger(rls: boolean): string[] {
	return [
		`CREATE FUNCTION strata_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
    BEGIN
      IF ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
        NEW.updated_at := NOW();
      END IF;
      RETURN NEW;
    END;
    $$`,
		`CREATE TRIGGER strata_users_updated_at BEFORE UPDATE ON users FOR EACH ROW
    ${rls ? 'WHEN (NEW.workspace_ids IS NOT DISTINCT FROM OLD.workspace_ids)\n    ' : ''}EXECUTE FUNCTION strata_touch_updated_at()`,
	];
}

/** Refuses the write that a trigger names, for every login. */
const REFUSE = `CREATE FUNCTION strata_refuse() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog AS $$
  BEGIN
    RAISE insufficient_privilege USING MESSAGE = TG_ARGV[0];
  END
  $$`;

const refusal = (trigger: string, message: string) =>
	`CREATE TRIGGER ${trigger} EXECUTE FUNCTION strata_refuse('${message}')`;

/**
 * Sessions and one-time tokens name an account and no workspace. A scope that names one row, by
 * the session id or the token hash, reads and ends that row; only the account's own scope
 * creates one.
 */
function credentialPolicies(): string[] {
	return [
		...['sessions', 'auth_one_time_tokens'].flatMap((table) => [
			`CREATE INDEX idx_${table}_identifier ON ${table}((user_id::text))`,
			...forceRowSecurity(table),
		]),
		`CREATE POLICY session_owner ON sessions
    USING (id = app_account_identifier() OR user_id::text = app_account_identifier())
    WITH CHECK (user_id::text = app_account_identifier())`,
		// A request touches last_active_at under the id of its session.
		`CREATE POLICY session_touch ON sessions FOR UPDATE
    USING (id = app_account_identifier()) WITH CHECK (id = app_account_identifier())`,
		REFUSE,
		refusal(
			'session_account BEFORE UPDATE OF user_id ON sessions FOR EACH ROW',
			'A session keeps its account',
		),
		`CREATE POLICY one_time_token_owner ON auth_one_time_tokens
    USING (token_hash = app_account_identifier() OR user_id::text = app_account_identifier())
    WITH CHECK (user_id::text = app_account_identifier())`,
	];
}

/**
 * Who sees an account: the scope that names its id or address, which may also write it, and every
 * workspace it is a member of, which may only read it.
 */
function accountPolicies(): string[] {
	const named = `id::text = app_account_identifier() OR email_lookup = app_account_identifier()`;

	return [
		'CREATE INDEX idx_users_identifier ON users((id::text))',
		'CREATE INDEX idx_users_workspace_ids ON users USING gin (workspace_ids) WITH (fastupdate = off)',
		...forceRowSecurity('users'),
		`CREATE POLICY account_self ON users USING (${named}) WITH CHECK (${named})`,
		// PostgreSQL tests the policies of a table in the reverse order of their names. This one
		// holds for every row of a workspace's list, so it has to come before account_self.
		`CREATE POLICY workspace_member ON users FOR SELECT
    USING (workspace_ids @> ARRAY[app_current_workspace_id()])`,
	];
}

/**
 * The only writer of users.workspace_ids. It adds to and removes from the stored array instead of
 * reading the memberships again: an UPDATE that waited for the row sees the committed array, a
 * subquery would see the memberships of its own snapshot. BEFORE, so that the account is locked
 * before a new membership and before the rows a removed one takes with it. An insert that ends in
 * ON CONFLICT changes nothing, because the workspace is in the array already.
 *
 * Nothing else writes the column. An UPDATE of other columns asks nothing.
 */
function accountWorkspacesTrigger(): string[] {
	return [
		`CREATE FUNCTION strata_account_workspaces() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DECLARE
    scope_identifier text := COALESCE(current_setting('app.account_identifier', true), '');
  BEGIN
    IF TG_OP = 'DELETE' THEN
      PERFORM set_config('app.account_identifier', OLD.user_id::text, true);
      UPDATE users SET workspace_ids = array_remove(workspace_ids, OLD.workspace_id)
        WHERE id = OLD.user_id;
    ELSE
      PERFORM set_config('app.account_identifier', NEW.user_id::text, true);
      -- Waits for whoever changes this account: the next statement reads the array as it then is.
      PERFORM 1 FROM users WHERE id = NEW.user_id FOR NO KEY UPDATE;
      UPDATE users SET workspace_ids = workspace_ids || NEW.workspace_id
        WHERE id = NEW.user_id AND NOT workspace_ids @> ARRAY[NEW.workspace_id];
    END IF;
    PERFORM set_config('app.account_identifier', scope_identifier, true);
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END
  $$`,
		'REVOKE ALL ON FUNCTION strata_account_workspaces() FROM PUBLIC',
		`CREATE TRIGGER strata_account_workspaces
    BEFORE INSERT OR DELETE ON workspace_memberships
    FOR EACH ROW EXECUTE FUNCTION strata_account_workspaces()`,
		refusal(
			'users_workspace_ids BEFORE UPDATE OF workspace_ids ON users FOR EACH ROW WHEN (pg_trigger_depth() = 0)',
			'users.workspace_ids follows the memberships',
		),
		refusal(
			"users_new_workspace_ids BEFORE INSERT ON users FOR EACH ROW WHEN (NEW.workspace_ids <> '{}')",
			'A new account is no member yet',
		),
	];
}

function tokenPolicies(): string[] {
	return [
		enableWorkspaceRlsSql('api_tokens'),
		'CREATE INDEX idx_api_tokens_workspace_id ON api_tokens(workspace_id,user_id)',
		'CREATE INDEX idx_api_tokens_identifier ON api_tokens((user_id::text))',
		`CREATE POLICY token_owner ON api_tokens
    USING (token_hash = app_account_identifier() OR user_id::text = app_account_identifier())
    WITH CHECK (user_id::text = app_account_identifier())`,
		`ALTER TABLE api_tokens ADD CONSTRAINT token_identity_has_no_abilities
    CHECK (workspace_id IS NOT NULL OR abilities::jsonb = '[]'::jsonb)`,
		`ALTER TABLE api_tokens ADD CONSTRAINT token_membership FOREIGN KEY (workspace_id, user_id)
    REFERENCES workspace_memberships (workspace_id, user_id) ON DELETE CASCADE`,
	];
}

/** The workspace the framework itself creates. */
export const LOCAL_WORKSPACE_SLUG = 'default';

const WORKSPACE_TABLE = `CREATE TABLE workspaces (
    id SERIAL PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'))
  )`;

/** What a workspace owns goes with it. */
const OF_WORKSPACE = ' REFERENCES workspaces(id) ON DELETE CASCADE';

/** Tables of the framework schema, which is there before `workspaces` is. */
const FRAMEWORK_TABLES = ['audit_log', 'strata_outbox_event'];

function accountTables(rls: boolean): string[] {
	return [
		...(rls ? [WORKSPACE_TABLE] : []),
		`CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    email_lookup TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    auth_version INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
    mfa_secret TEXT,
    mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    mfa_recovery_codes TEXT,
    mfa_last_totp_step BIGINT,
    session_valid_after TIMESTAMPTZ,
    email_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()${rls ? ",\n    workspace_ids INTEGER[] NOT NULL DEFAULT '{}'" : ''}
  )`,
		...updatedAtTrigger(rls),
		`CREATE TABLE auth_one_time_tokens (
    id SERIAL PRIMARY KEY,
    purpose TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    email TEXT
  )`,
		`CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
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
    workspace_id INTEGER,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    abilities TEXT NOT NULL DEFAULT '[]',
    expires_at TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
	];
}

/**
 * The one write to `workspaces` the runtime login can cause: a workspace and its owner's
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
    scope_workspace text := COALESCE(current_setting('app.workspace_id', true), '');
    scope_identifier text := COALESCE(current_setting('app.account_identifier', true), '');
  BEGIN
    IF length(new_slug) > 63 OR new_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' THEN
      RAISE EXCEPTION 'Invalid workspace slug.';
    END IF;
    -- One creation at a time per account, so that the count below holds.
    PERFORM pg_advisory_xact_lock(hashtext('strata_create_workspace'), owner_id);
    PERFORM set_config('app.account_identifier', owner_id::text, true);
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = owner_id AND is_active) THEN
      RAISE EXCEPTION 'No active account to own the workspace.';
    END IF;
    IF (SELECT count(*) FROM workspace_memberships WHERE user_id = owner_id AND role = 'owner')
      >= ${WORKSPACES_PER_ACCOUNT} THEN
      created := 0;
    ELSE
      INSERT INTO workspaces (slug) VALUES (new_slug) ON CONFLICT (slug) DO NOTHING
        RETURNING id INTO created;
      IF created IS NOT NULL THEN
        PERFORM set_config('app.workspace_id', created::text, true);
        INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
          VALUES (created, owner_id, 'owner', 'active');
      END IF;
    END IF;
    PERFORM set_config('app.workspace_id', scope_workspace, true);
    PERFORM set_config('app.account_identifier', scope_identifier, true);
    RETURN created;
  END
  $$`,
		// The runtime grants give it back to the runtime role alone.
		'REVOKE ALL ON FUNCTION strata_create_workspace(text, integer) FROM PUBLIC',
	];
}

function workspaceStatements(): string[] {
	return [
		// NOT VALID: a rollback of this schema leaves the rows of the local workspace in them.
		...FRAMEWORK_TABLES.map(
			(table) =>
				`ALTER TABLE IF EXISTS ${table} ADD CONSTRAINT ${table}_workspace FOREIGN KEY (workspace_id)${OF_WORKSPACE} NOT VALID`,
		),
		RLS_HELPER_SQL,
		...accountPolicies(),
		...credentialPolicies(),
		`CREATE TABLE workspace_memberships (
    workspace_id INTEGER NOT NULL${OF_WORKSPACE},
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('invited', 'active', 'suspended')),
    PRIMARY KEY (workspace_id, user_id)
  )`,
		'CREATE INDEX workspace_memberships_user ON workspace_memberships (user_id, workspace_id)',
		...forceRowSecurity('workspace_memberships'),
		`CREATE POLICY workspace_current ON workspace_memberships
    USING (workspace_id = app_current_workspace_id())
    WITH CHECK (workspace_id = app_current_workspace_id())`,
		`CREATE POLICY workspace_account ON workspace_memberships FOR SELECT
    USING (user_id::text = app_account_identifier())`,
		// The workspace alone adds nobody: the scope names the account too, by its id or address.
		`CREATE POLICY workspace_names_account ON workspace_memberships AS RESTRICTIVE FOR INSERT
    WITH CHECK (user_id::text = app_account_identifier() OR EXISTS (
      SELECT 1 FROM users u WHERE u.id = workspace_memberships.user_id
        AND u.email_lookup = app_account_identifier()
    ))`,
		...accountWorkspacesTrigger(),
		refusal(
			'membership_key BEFORE UPDATE OF workspace_id, user_id ON workspace_memberships FOR EACH ROW',
			'A membership keeps its workspace and account',
		),
		...workspaceInvitationSql(),
		...tokenPolicies(),
		...createWorkspaceFunction(),
	];
}

function enterpriseIdentityStatements(rls: boolean): string[] {
	return [
		`CREATE TABLE auth_external_identities (
    binding_key TEXT PRIMARY KEY CHECK (binding_key ~ '^sso:[0-9a-f]{64}$'),
    provider_key TEXT NOT NULL CHECK (provider_key ~ '^[0-9a-f]{64}$'),
    workspace_id INTEGER NOT NULL CHECK (workspace_id > 0)${rls ? OF_WORKSPACE : ''},
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE (workspace_id, user_id, provider_key)
  )`,
		'CREATE INDEX auth_external_identities_user ON auth_external_identities (user_id)',
		...(rls
			? [
					...forceRowSecurity('auth_external_identities'),
					'CREATE POLICY external_identity_binding ON auth_external_identities USING (binding_key = (SELECT app_account_identifier())) WITH CHECK (binding_key = (SELECT app_account_identifier()))',
				]
			: []),
	];
}

/**
 * A directory manages the accounts it created, also after one is no member any more:
 * `strata_account` reads the one that an id or an address names, in the scope of that account
 * alone. With the workspace in scope too, PostgreSQL would read every member to find it.
 * A profile is made for a member. `strata_is_member` is VOLATILE, so it also sees the membership that
 * the same statement creates.
 */
function managedAccounts(): string[] {
	return [
		`CREATE FUNCTION strata_account(identifier text) RETURNS TABLE
    (id integer, email text, email_lookup text, is_active boolean, created_at timestamptz,
      updated_at timestamptz)
    LANGUAGE plpgsql STRICT ROWS 1 SET search_path = public, pg_temp AS $$
  DECLARE
    scope_workspace text := COALESCE(current_setting('app.workspace_id', true), '');
    scope_identifier text := COALESCE(current_setting('app.account_identifier', true), '');
  BEGIN
    PERFORM set_config('app.workspace_id', '', true);
    PERFORM set_config('app.account_identifier', identifier, true);
    RETURN QUERY SELECT u.id, u.email, u.email_lookup, u.is_active, u.created_at, u.updated_at
      FROM users u WHERE u.id::text = identifier OR u.email_lookup = identifier;
    PERFORM set_config('app.workspace_id', scope_workspace, true);
    PERFORM set_config('app.account_identifier', scope_identifier, true);
  END
  $$`,
		`CREATE FUNCTION strata_is_member(workspace integer, account integer) RETURNS boolean
    LANGUAGE plpgsql VOLATILE SET search_path = public, pg_temp AS $$
  BEGIN
    RETURN EXISTS (
      SELECT 1 FROM workspace_memberships WHERE workspace_id = workspace AND user_id = account
    );
  END
  $$`,
		`CREATE POLICY profile_of_member ON auth_scim_profiles AS RESTRICTIVE FOR INSERT
    WITH CHECK (strata_is_member(workspace_id, user_id))`,
		refusal(
			'profile_key BEFORE UPDATE OF workspace_id, user_id ON auth_scim_profiles FOR EACH ROW',
			'A directory profile keeps its workspace and account',
		),
	];
}

/** Without workspaces `workspace_id` is always 1, as in `auth_external_identities`. */
function scimProfileStatements(rls: boolean): string[] {
	return [
		`CREATE TABLE auth_scim_profiles (
    id UUID PRIMARY KEY,
    workspace_id INTEGER NOT NULL${rls ? OF_WORKSPACE : ''},
    user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    user_name TEXT NOT NULL CHECK (length(user_name) BETWEEN 1 AND 254),
    user_name_key TEXT NOT NULL,
    external_id TEXT,
    name JSONB NOT NULL CHECK (jsonb_typeof(name) = 'object'),
    display_name TEXT,
    email_type TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TIMESTAMPTZ,
    UNIQUE (workspace_id, user_name_key),
    UNIQUE (workspace_id, external_id)
  )`,
		...(rls ? [enableWorkspaceRlsSql('auth_scim_profiles'), ...managedAccounts()] : []),
	];
}

const passkeyTables = ['auth_passkey_challenges', 'auth_passkeys'];

function passkeyStatements(rls: boolean): string[] {
	return [
		'CREATE TABLE auth_passkeys (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, name VARCHAR(80) NOT NULL, public_key TEXT NOT NULL, counter BIGINT NOT NULL, device_type TEXT NOT NULL, backed_up BOOLEAN NOT NULL)',
		'CREATE INDEX auth_passkeys_owner ON auth_passkeys(user_id)',
		// The id is the hash of the challenge. A sign-in asked for an unknown address has no owner.
		`CREATE TABLE auth_passkey_challenges (id TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, purpose TEXT NOT NULL, workspace_id INTEGER NOT NULL${rls ? OF_WORKSPACE : ''}, auth_version INTEGER NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`,
		...(rls
			? passkeyTables
					.flatMap((table) => [
						...forceRowSecurity(table),
						`CREATE POLICY ${table}_owner ON ${table} USING (user_id::text = app_account_identifier()) WITH CHECK (user_id::text = app_account_identifier())`,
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
      WHERE i.workspace_id = workspace_memberships.workspace_id AND i.role = workspace_memberships.role
        AND i.expires_at > clock_timestamp()
        AND NOT EXISTS (
          SELECT 1 FROM workspace_removals r
          WHERE r.workspace_id = i.workspace_id AND r.user_id = workspace_memberships.user_id
            AND r.removed_at >= i.created_at
        )
    )`;

	// As a number too: that comparison may run before the policies of `users`, so its key answers.
	const ownEmail = `email_lookup = (
      SELECT u.email_lookup FROM users u WHERE u.id::text = app_account_identifier()
        AND u.id = CASE WHEN pg_input_is_valid(app_account_identifier(), 'integer')
          THEN app_account_identifier()::integer END
    )`;

	return [
		`CREATE TABLE workspace_invitations (
    id UUID NOT NULL DEFAULT uuidv7() UNIQUE,
    workspace_id INTEGER NOT NULL${OF_WORKSPACE},
    email_lookup TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    mailed_at TIMESTAMPTZ,
    PRIMARY KEY (workspace_id, email_lookup)
  )`,
		`CREATE TABLE workspace_removals (
    workspace_id INTEGER NOT NULL${OF_WORKSPACE},
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    removed_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  )`,
		...['workspace_invitations', 'workspace_removals'].flatMap((table) => [
			...forceRowSecurity(table),
			`CREATE POLICY workspace_current ON ${table}
    USING (workspace_id = app_current_workspace_id())
    WITH CHECK (workspace_id = app_current_workspace_id())`,
		]),
		`CREATE POLICY workspace_invitee ON workspace_invitations FOR SELECT
    USING (${ownEmail})`,
		// A signed link names its invitation; a sign-in names the address it was given.
		`CREATE POLICY workspace_invitation_named ON workspace_invitations FOR SELECT
    USING (id::text = app_account_identifier() OR email_lookup = app_account_identifier())`,
		// The invited account can end its invitation and never reopen it.
		`CREATE POLICY workspace_invitee_ends ON workspace_invitations FOR UPDATE
    USING (${ownEmail}) WITH CHECK (${ownEmail} AND expires_at <= clock_timestamp())`,
		`CREATE POLICY workspace_account ON workspace_removals FOR SELECT
    USING (user_id::text = app_account_identifier())`,
		`CREATE POLICY workspace_accept_new_invitation ON workspace_memberships FOR INSERT
    WITH CHECK (user_id::text = app_account_identifier() AND status = 'active' AND ${invitationMatches})`,
		`CREATE POLICY workspace_accept_invitation ON workspace_memberships FOR UPDATE
    USING (user_id::text = app_account_identifier() AND role = 'member' AND status = 'invited')
    WITH CHECK (user_id::text = app_account_identifier() AND status = 'active'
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

function schemaStatements(rls: boolean): string[] {
	return [
		...accountTables(rls),
		...(rls ? workspaceStatements() : []),
		...enterpriseIdentityStatements(rls),
		...scimProfileStatements(rls),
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
function schemaTables(rls: boolean): string[] {
	return [
		'initial_admin_provisioning',
		'auth_passkey_challenges',
		'auth_passkeys',
		'auth_scim_profiles',
		'auth_external_identities',
		'auth_saml_requests',
		'auth_saml_assertions',
		'api_tokens',
		'sessions',
		'auth_one_time_tokens',
		...(rls ? ['workspace_invitations', 'workspace_removals', 'workspace_memberships'] : []),
		'users',
		...(rls ? ['workspaces'] : []),
	];
}

export function createAccountSchemaMigration(
	name: string,
	options: AccountSchemaMigrationOptions = {},
): AccountSchemaMigration {
	const rls = options.rls === true;

	return {
		name,
		accountSchema: Object.freeze({ rls }),
		async up(db) {
			for (const statement of schemaStatements(rls)) {
				await db.unsafe(statement);
			}
		},
		async down(db) {
			const drops = [
				...(rls
					? FRAMEWORK_TABLES.map(
							(table) =>
								`ALTER TABLE IF EXISTS ${table} DROP CONSTRAINT IF EXISTS ${table}_workspace`,
						)
					: []),
				// In one statement: policies of these tables refer to one another.
				`DROP TABLE ${schemaTables(rls).join(', ')}`,
				'DROP FUNCTION strata_touch_updated_at()',
				...(rls
					? [
							'DROP FUNCTION strata_account(text)',
							'DROP FUNCTION strata_is_member(integer, integer)',
							'DROP FUNCTION strata_refuse()',
							'DROP FUNCTION strata_account_workspaces()',
							'DROP FUNCTION strata_create_workspace(text, integer)',
						]
					: []),
			];

			// The local workspace `migrate` creates does not count.
			await db.unsafe(
				whileTablesEmptySql({
					tables: [
						'users',
						'initial_admin_provisioning',
						...(rls ? [{ name: 'workspaces', holding: `slug <> '${LOCAL_WORKSPACE_SLUG}'` }] : []),
					],
					message: `Cannot roll back the account schema while it holds users${rls ? ', workspaces' : ''} or a provisioning claim.`,
					statements: drops,
				}),
			);
		},
	};
}
