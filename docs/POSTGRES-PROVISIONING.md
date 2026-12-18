# PostgreSQL provisioning and migration identities

Database/role provisioning and application schema migrations have different privilege requirements. HTTP servers and workers should connect as a separate, non-owning runtime role with `NOSUPERUSER NOBYPASSRLS`. Keep migration credentials out of those processes. For RLS tenancy, retain the generated policies, `FORCE ROW LEVEL SECURITY` and transaction-local tenant context; removing a schema grant does not replace those controls.

## Role provisioning requires catalog administration

`ensurePostgresAppRole` creates or alters a cluster-wide login role, including its password and role attributes, then grants access in the application database. `ensurePostgresDatabaseAndAppRole` also creates the database when needed. These administrative helpers are not schema-only migration runners.

Role creation/rotation takes `LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE`. The catalog is shared by all databases in the PostgreSQL cluster. The lock serializes cooperating first creation and existing-role changes across databases, remaining held through commit or rollback; connection loss releases it. A database-local advisory lock cannot provide that guarantee. The separate database advisory lock serializes cooperating privilege/default-ACL batches in one application database; it does not replace the role-catalog lock.

`CREATEROLE` alone does **not** authorize the catalog lock. A non-superuser can successfully create an ordinary role and still receive SQLSTATE `42501` from full Strata provisioning. Use a suitably authorized cluster administrator for that operation. Do not grant catalog write privileges to runtime or migration roles merely to satisfy this helper. Managed services may restrict catalog administration even for their administrative accounts; qualify that provider separately. This constraint was reproduced on disposable PostgreSQL 14 and 17, not on Neon.

### Administrative connection

When `MIGRATION_DATABASE_URL` is set, provisioning and migrations use exactly that credential. If it cannot connect, the command fails and names it (user, host and database, never the password); it does not retry with another account. Only development and test environments without `MIGRATION_DATABASE_URL` try the `postgres` superuser on the runtime host, first with the generated development password (`dev-postgres-change-me`) and then with the legacy `postgres` password, and print a warning naming the account that succeeded. Production and staging never try those passwords: set `MIGRATION_DATABASE_URL`, or pass `superuserPassword` to the provisioning helpers. When every candidate fails the error lists each attempt with its reason.

### Names

Database and role names are quoted identifiers, so a name may be a reserved word (`user`), contain upper-case letters or start with a digit. PostgreSQL truncates identifiers longer than 63 bytes, so provisioning refuses a longer database or role name before connecting instead of creating a differently named object. Names must not be empty or contain a NUL character.

### Temporary tables and large objects

PostgreSQL grants `TEMPORARY` on every database to PUBLIC. A runtime session that creates a temporary table can shadow an unqualified table name for later requests on the same pooled connection. Provisioning revokes `TEMPORARY` from PUBLIC and from the runtime role on the application database, and startup warns when the live runtime login can still create temporary tables (for example through another role's grant). Large objects (`lo_create`, `lo_import`) are not tenant-scoped and are not used by Strata; PostgreSQL lets any login call them. Where tenants must not share them, revoke `EXECUTE` on those functions from PUBLIC as a cluster administrator.

## Externally provisioned databases and roles

An administrator or the provider may create the database and roles separately. Give the migration identity ownership of the application schema/objects (or the specific DDL rights its migrations need). A database owner with `NOCREATEDB NOCREATEROLE NOSUPERUSER NOBYPASSRLS` can then run the existing public migration API without provisioning roles:

```typescript
import { join } from 'node:path';

import { runWithSqlDialect } from '@getstrata/core/database/dialect';
import { loadMigrationsFromDirectory, migrateDatabase } from '@getstrata/core/database/migrations';
import {
	grantPostgresAppRolePrivileges,
	postgresDatabaseNameFromUrl,
} from '@getstrata/core/tenant/enableTenantRls';
import { SQL } from 'bun';

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!ownerUrl || !runtimeUrl) throw new Error('Explicit migration and runtime URLs required');
// Both URLs must target the same, already provisioned application database.
if (postgresDatabaseNameFromUrl(ownerUrl) !== postgresDatabaseNameFromUrl(runtimeUrl))
	throw new Error('Migration and runtime databases must match');
const owner = new SQL({ url: ownerUrl, max: 1 });
try {
	const migrations = await loadMigrationsFromDirectory(join(import.meta.dir, 'migrations'));
	await runWithSqlDialect('pgsql', () =>
		migrateDatabase(owner, migrations, { advisoryLock: true }),
	);
	await grantPostgresAppRolePrivileges(owner, {
		database: postgresDatabaseNameFromUrl(runtimeUrl),
		role: decodeURIComponent(new URL(runtimeUrl).username),
		rls: true, // Use the grant profile that matches the application's tenancy.
	});
} finally {
	await owner.close();
}
```

The owner must be authorized to grant/revoke the requested database/schema/object privileges. This grant-only helper does not create/alter roles, rotate passwords or lock `pg_authid`. Its default privileges apply to objects subsequently created **by that same migration identity**; another object creator needs its own default ACLs. Include all generated application migrations, including tenancy/RLS migrations. If administrators manage runtime ACLs independently, they can apply their chosen policy instead of calling the convenience grant helper.

The generated PostgreSQL `migrate`/`migrate:fresh` convenience commands explicitly request provisioning before running migrations. Setting `MIGRATION_DATABASE_URL` to a restricted owner does not turn off that step. For externally provisioned deployments, retain an explicit schema-only command like the above rather than editing installed packages or adding a second provisioning API. Generated rollback avoids role creation/rotation but retains post-operation runtime privilege repair and requires the appropriate object-owner rights. Explicit migrate, fresh and rollback remain administrative operations even when they have no pending migration changes.

### Read-only migration status

`bun run src/db/status.ts` inspects existing migration history without provisioning, DDL, ownership changes or runtime privilege repair. Its PostgreSQL connection needs database CONNECT, schema USAGE and SELECT on `framework_migrations`; it does not need schema CREATE, role administration or the authority to grant runtime privileges. The public `getMigrationStatus()` likewise reads existing history. Missing history or insufficient SELECT access produces the database error without creating a replacement table or treating lost history as an empty migration set. An existing empty history table still reports pending migrations. Initialize a new database through an explicit migration command first; investigate unexpectedly missing history instead of recreating it through status.

Boot an explicitly migrated generated app with `bootstrapApp({ migrate: false })`; this also disables automatic local provisioning. Production/staging runtime startup already resolves and validates the pre-existing runtime connection without provisioning. A custom migration requiring an extension, role, database or other privileged object still needs an administrator for that operation: the public runner cannot create privileges its connection lacks.

## Runtime schema CREATE

The shared grant renderer grants `USAGE` on `public`, without adding `CREATE`. Ordinary HTTP/ORM reads, updates/deletes and sequence-backed inserts, failed-job persistence and SQL outbox delivery do not need schema `CREATE`. Their tables, sequences and RLS policies are installed by migrations. Runtime migrations or application-defined DDL do require a separate authorized identity.

Review existing ownership, role memberships and grants to PUBLIC separately. These can confer schema creation privileges even when the application login has no direct grant.

Fresh PostgreSQL 19 databases do not grant schema `CREATE` to PUBLIC and use `pg_database_owner` as the `public` schema owner. A database upgraded or restored from PostgreSQL 14 or earlier may retain the old ACL and ownership. `NOINHERIT` is not proof that a login cannot gain schema privileges: explicit membership inheritance options on newer PostgreSQL, `SET ROLE`, schema ownership, or database ownership through `pg_database_owner` can supply them.

### Existing applications and adoption

Installing a corrected package or rerunning grants does not revoke an older `CREATE` grant. Generated init SQL is an application file and only runs automatically for an empty database volume; package installation does not rewrite it or alter an existing volume. Adopt the corrected generated SQL for future provisioning, and review existing databases explicitly before tightening permissions.

Inspect the live **runtime connection**, not just the configured username:

```sql
SELECT session_user, current_user, current_database(),
       has_schema_privilege(current_user, 'public', 'USAGE') AS schema_usage,
       has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create;
SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit
FROM pg_roles WHERE rolname = current_user;
SELECT pg_get_userbyid(datdba) AS database_owner
FROM pg_database WHERE datname = current_database();
SELECT pg_get_userbyid(nspowner) AS schema_owner, nspacl
FROM pg_namespace WHERE nspname = 'public';
SELECT pg_get_userbyid(roleid) AS parent_role, pg_get_userbyid(member) AS member,
       admin_option
FROM pg_auth_members;
```

Inspect inherited memberships recursively, including `inherit_option` and `set_option`. Schema ACL entries for PUBLIC, owners and parent roles matter as well as the runtime role's direct entry. Migration and runtime identities must be different if runtime DDL is to be denied.

After confirming no runtime feature/custom extension performs DDL, an authorized administrator/schema owner can remove an old direct grant:

```sql
REVOKE CREATE ON SCHEMA public FROM strata_app;
```

Where PUBLIC still has `CREATE`, separately assess the other users of that schema before revoking it from PUBLIC. If runtime owns the database/schema, first plan ownership transfer to the migration identity, including any runtime-owned objects; revocation alone does not establish a durable non-owning boundary. Address inherited/assumable roles explicitly. Do not automatically strip shared grants or memberships from a library helper.

Recheck effective privileges on a fresh runtime login. Verify that runtime `CREATE TABLE` fails with `42501`, migration DDL succeeds under the owner, sequence-backed inserts/read/update/delete and applicable queue/outbox operations still work, and cross-tenant reads/writes remain denied. Existing apps using a schema-only migration command still need that adaptation when cluster provisioning is unavailable; the schema-grant correction does not change the catalog-administration requirement.

For rollback, restore only the specific grant or membership actually removed, under administrator control. Reinstalling an older package does not undo a revocation. Restoring runtime schema `CREATE` deliberately restores its ability to create objects and should not be necessary for the framework operations above.

## Runtime table and sequence privileges

The shared renderer reserves table maintenance for the migration or administrator
identity. It replaces the runtime login's direct table and sequence privileges
on the tables it manages whenever the migration command reapplies grants. It
manages every table of a non-RLS application. Non-RLS applications receive
table `SELECT, INSERT, UPDATE, DELETE` and sequence `USAGE, SELECT`, including
the executing migration owner's default ACLs for future objects.

For RLS applications, the renderer applies grants after each migration run and
manages only the tables it knows: the framework tables below, the tables the
application declares, and every tenant-owned table, which is any table with row
security enabled or with at least one policy. It revokes all runtime privileges on
those tables and on the sequences their columns own, then grants them again. A
tenant-owned table that forces RLS receives ordinary DML, subject to its policies.
One that does not force RLS receives nothing: after
`ALTER TABLE ... NO FORCE ROW LEVEL SECURITY`, or `DISABLE ROW LEVEL SECURITY` while a
policy remains, the next grant run removes the runtime role's access, including grants
your own migrations wrote. Run `ALTER TABLE ... FORCE ROW LEVEL SECURITY` (and
`ENABLE` if you disabled it), then migrate again to restore access. These framework
tables have narrower access:

| Table                                                                     | Runtime privileges       |
| ------------------------------------------------------------------------- | ------------------------ |
| `tenant`, `failed_job`, `strata_encryption_rotation`                      | None                     |
| `framework_migrations`                                                    | `SELECT`                 |
| `auth_saml_assertions`                                                    | `SELECT, INSERT, DELETE` |
| `audit_log`, `strata_outbox_event`, `strata_outbox_delivery` (forced RLS) | `SELECT, INSERT`         |

`api_tokens`, `auth_one_time_tokens` and `sessions` are framework tables too: they
receive DML only while they force RLS. Runtime sequence permissions cover sequences
owned by columns on managed tables where runtime can insert.

### Application runtime grants

An application declares the runtime privileges of its own tables when they differ
from the default, and passes the declaration as `runtimeGrants` to `ensureDatabase`
and `withMigrationDatabase` (`@getstrata/bootstrap/databaseCommands`). A generated
RLS app keeps it in `src/db/runtimeGrants.ts`:

```ts
import type { PostgresRuntimeGrants } from '@getstrata/core/tenant/enableTenantRls';

export const runtimeGrants: PostgresRuntimeGrants = {
	initial_admin_provisioning: null,
	stripe_webhook_event: { privileges: ['INSERT'], shared: true },
	subscription: { privileges: ['SELECT'], forced: true },
	webhook_deliveries: { privileges: ['INSERT'] },
	webhooks: { privileges: ['SELECT'] },
};
```

Each entry lists privileges from `SELECT`, `INSERT`, `UPDATE` and `DELETE`. `forced`
grants them only while the table forces RLS. `shared` marks a table every tenant may
reach by design, which the isolation check below does not refuse. `null` keeps the
table behind the operations or migration connection. A declared table is managed
like a framework table: its runtime privileges are revoked and granted again on
every run. Framework tables cannot be declared. Declarations apply only to RLS
databases; without RLS every table receives DML.

An application that passes no declaration (one generated before declarations
existed) keeps the grants earlier releases gave the starter's tables: `users`,
`workspace_memberships`, `auth_passkeys` and `auth_passkey_challenges` receive DML
while they force RLS, `subscription` `SELECT` while it forces RLS, `webhooks`
`SELECT`, `webhook_deliveries` and `stripe_webhook_event` (shared) `INSERT`, and
`initial_admin_provisioning` nothing. Pass an explicit declaration (an empty object
for none) to manage only your own list.

Every other table, with no row security, no policy and no declaration, belongs to the
application. The renderer neither grants nor revokes its row privileges, and the RLS profile
grants no default table or sequence privileges, so a new application table starts
without runtime access. Grant what a custom platform-wide table needs (a lookup
or reference table, for example) in the migration that creates it; the grant
survives later migrations:

```ts
await db.unsafe('CREATE TABLE countries (code TEXT PRIMARY KEY, name TEXT NOT NULL)');
await db.unsafe('GRANT SELECT ON countries TO strata_app');
```

Use the runtime role your deployment provisions. A tenant-owned table needs a
policy and forced RLS instead; the renderer then manages its grants and replaces
any grant your migration writes for it. The renderer keeps the row privileges
(`SELECT`, `INSERT`, `UPDATE`, `DELETE`) of application tables as your
migrations wrote them, so a table that an earlier release granted to the runtime
role (such as `ALL TABLES` grants or default privileges from an older
provisioning script) keeps those row privileges.
Revoke them in a migration if the table should not be reachable at runtime.

Schema `USAGE` and function `EXECUTE` remain available. Full provisioning,
the grant-only helper and generated init and repeatable SQL use these rules.

The grant helper also removes direct `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` and sequence `UPDATE` (`setval`) privileges. Run schema changes, maintenance and sequence resets through a separate administrative command. Keep migration credentials out of HTTP servers and workers.

### Adopt the object-grant correction deliberately

1. Package installation alone does not update live ACLs or rewrite application-owned SQL files. Replace older `db/ensure-postgres-app-role.sql` and `docker/postgres-init/01-strata-app-role.sql` with the corrected generated policy, retaining your reviewed database/role/credential configuration. Old SQL or old helper versions can restore the unsafe `ALL` grants. Docker init SQL only runs automatically for an empty volume.
2. As the authorized migration/object owner, run the corrected grant-only helper shown above after migrations, or apply the reviewed corrected SQL explicitly. Generated CLI migration commands also reapply grants, but still require full role-provisioning privileges. Externally provisioned deployments should retain their explicit schema-only migration command and invoke the grant-only helper if they want this policy; the catalog-administration constraint has not changed.
3. Apply future-object policy for **each actual object creator**. Per-schema defaults add to global defaults: revoking a per-schema grant cannot cancel a global default grant. Review global/default ACLs separately before tightening them. This helper intentionally does not rewrite another creator's defaults, PUBLIC, memberships, ownership or shared policies. Dependent onward grants may cause revocation to fail; there is no silent skip or `CASCADE` removal.
4. Verify effective privileges using a fresh runtime login, then run real application/worker CRUD and sequence inserts. Check both existing tables and a table created later by the actual migration identity. Verify tenant isolation, denied maintenance, and migration/admin operations separately.

For an app with user accounts, inspect the effective rights on the `users` table and its ID sequence. Substitute the table and sequence names from your schema if they differ. Check `MAINTAIN` as well (`has_table_privilege(current_user, 'users', 'MAINTAIN')`).

```sql
SELECT current_user, session_user,
       has_table_privilege(current_user, 'users', 'SELECT') AS can_select,
       has_table_privilege(current_user, 'users', 'INSERT') AS can_insert,
       has_table_privilege(current_user, 'users', 'UPDATE') AS can_update,
       has_table_privilege(current_user, 'users', 'DELETE') AS can_delete,
       has_table_privilege(current_user, 'users', 'TRUNCATE') AS can_truncate,
       has_table_privilege(current_user, 'users', 'REFERENCES') AS can_reference,
       has_table_privilege(current_user, 'users', 'TRIGGER') AS can_trigger,
       has_sequence_privilege(current_user, 'users_id_seq', 'USAGE') AS sequence_usage,
       has_sequence_privilege(current_user, 'users_id_seq', 'UPDATE') AS can_reset_sequence;
SELECT defaclrole::regrole AS creator, defaclnamespace::regnamespace AS schema,
       defaclobjtype, defaclacl
FROM pg_default_acl;
```

A surviving maintenance right may come from PUBLIC, inherited/assumable roles, ownership or global defaults rather than the helper's direct grant. Use the membership/ownership inspection above and inspect table ACLs (`pg_class.relacl`) and schema ACLs as well. A runtime owner, superuser or BYPASSRLS identity is not repaired into a non-owning role merely by changing object grants.

The installed generated-app acceptance exercises fresh grants, CLI repair without a pending migration, and the emitted init/repeatable SQL against installed candidate packages. It boots without runtime administrator credentials, uses generated models for tenant CRUD and verifies failed-job persistence through the operations connection. Managed-provider behavior, including Neon, remains unverified. Existing apps' explicit migration adaptation remains necessary where cluster provisioning is unavailable.

For rollback, separate application rollback from ACL rollback. Installing an older release does not restore revoked privileges, but rerunning its old provisioning helper/SQL will reintroduce broad grants. Keep the corrected ACL policy in administrative tooling when rolling back application code. If a custom maintenance operation fails, grant only its reviewed requirement to a separate maintenance identity; do not blindly restore runtime `ALL`.

PostgreSQL references: [table locks](https://www.postgresql.org/docs/17/sql-lock.html), [PostgreSQL 15 public schema changes](https://www.postgresql.org/docs/15/release-15.html), [role membership](https://www.postgresql.org/docs/17/role-membership.html), [RLS scope](https://www.postgresql.org/docs/17/ddl-rowsecurity.html), [table/sequence privileges](https://www.postgresql.org/docs/17/sql-grant.html), [default ACL scope](https://www.postgresql.org/docs/17/sql-alterdefaultprivileges.html).
