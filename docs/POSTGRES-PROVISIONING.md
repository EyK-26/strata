# PostgreSQL provisioning and migration identities

Database/role provisioning and application schema migrations have different privilege requirements. HTTP servers and workers should connect as a separate, non-owning runtime role with `NOSUPERUSER NOBYPASSRLS`. Keep migration credentials out of those processes. For RLS tenancy, retain the generated policies, `FORCE ROW LEVEL SECURITY` and transaction-local tenant context; removing a schema grant does not replace those controls.

## Role provisioning requires catalog administration

`ensurePostgresAppRole` creates or alters a cluster-wide login role, including its password and role attributes, then grants access in the application database. `ensurePostgresDatabaseAndAppRole` also creates the database when needed. These administrative helpers are not schema-only migration runners.

When the generated application provisions a database, specify the runtime login in the runtime URL. In production and staging this must be a restricted login distinct from the migration owner. Set `STRATA_APP_PASSWORD` to match the runtime credential. Provisioning manages the default `strata_app` password across the cluster. For a custom runtime login it creates the role if missing, preserves an existing restricted login's password and rejects privileged logins or memberships. Rotate an existing custom password through your database administrator. Use a separate test cluster if development and test need different passwords for the same login.

Existing custom logins keep their password and role attributes. Provisioning checks the login and every direct or indirect parent role, including memberships reachable through `SET ROLE` and non-inheriting edges. It refuses `SUPERUSER`, `CREATEDB`, `CREATEROLE`, `REPLICATION`, `BYPASSRLS`, membership administration (`ADMIN OPTION`), database ownership anywhere in the cluster, and schema/table ownership in the connected database. Broad predefined roles are refused: `pg_read_all_data`, `pg_write_all_data`, cluster-wide monitoring/settings/statistics, server file/program access, backend/autovacuum signalling, checkpoint, subscription creation, reserved connections and maintenance. These administrative-role checks are shared with operations-role validation; the operations identity alone may have `BYPASSRLS`.

Ordinary application-specific group memberships are supported when their effective grants satisfy the runtime policy. The grant batch checks the login and its parent roles for schema `CREATE`, temporary-table creation, table maintenance, sequence reset privileges and access to sequences owned by protected RLS tables. It also checks access to protected framework tables and application-declared runtime grants in RLS databases, including column grants. Non-RLS audit logs retain their append-only policy. Incompatible inherited or PUBLIC grants cause the batch to roll back; Strata does not repair other roles or PUBLIC table ACLs. The default runtime login has the same checks after its managed attributes are applied. Custom-role authority is checked before creating a missing database, and grants and password changes in the application database are atomic. Database creation itself is a separate PostgreSQL operation; infrastructure or concurrent catalog changes after that precheck can still leave an empty newly created database.

A PostgreSQL login and its memberships are cluster-wide, even when development and test use different databases. Provisioning cannot establish isolation against future administrator changes, arbitrary privileged functions/extensions, or grants in other databases. Review those separately, and rerun privilege validation after role or ACL changes. Use separate clusters when tests must not share role credentials or administration with development.

Role creation/rotation takes `LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE`. The catalog is shared by all databases in the PostgreSQL cluster. The lock serializes cooperating first creation and existing-role changes across databases, remaining held through commit or rollback; connection loss releases it. A database-local advisory lock cannot provide that guarantee. The separate database advisory lock serializes cooperating privilege/default-ACL batches in one application database; it does not replace the role-catalog lock.

`CREATEROLE` alone does **not** authorize the catalog lock. A non-superuser can successfully create an ordinary role and still receive SQLSTATE `42501` from full Strata provisioning. Use a suitably authorized cluster administrator for that operation. Do not grant catalog write privileges to runtime or migration roles merely to satisfy this helper. Managed services may restrict catalog administration even for their administrative accounts; qualify that provider separately. This constraint was reproduced on disposable PostgreSQL 14 and 17, not on Neon.

### Administrative connection

When `MIGRATION_DATABASE_URL` is set, provisioning and migrations use that endpoint and credential with the runtime URL's database name. A maintenance path such as `/postgres` in the migration URL does not change the application database being migrated. Maintenance connections use `postgres` or `template1` only to create a missing database. The shared effective-target resolver also supplies deterministic test isolation validation. If it cannot connect, the command fails and names it (user, host and database, never the password); it does not retry with another account. Only development and test environments without `MIGRATION_DATABASE_URL` try the `postgres` superuser on the runtime host, with the generated development password (`dev-postgres-change-me`), and print a warning naming the account that succeeded. Production and staging never try that password: set `MIGRATION_DATABASE_URL`, or pass `superuserPassword` to the provisioning helpers. When every candidate fails the error lists each attempt with its reason.

### Names

Database and role names are quoted identifiers, so a name may be a reserved word (`user`), contain upper-case letters or start with a digit. PostgreSQL truncates identifiers longer than 63 bytes, so provisioning refuses a longer database or role name before connecting instead of creating a differently named object. Names must not be empty or contain a NUL character. Application and test database names must also exclude `postgres`, `template0` and `template1`. A migration URL may still name a maintenance database because the effective migration target is derived from the runtime URL.

### Temporary tables and large objects

PostgreSQL grants `TEMPORARY` on every database to PUBLIC. A runtime session that creates a temporary table can shadow an unqualified table name for later requests on the same pooled connection. Provisioning revokes `TEMPORARY` from PUBLIC and from the runtime role on the application database, and startup warns when the live runtime login can still create temporary tables (for example through another role's grant). Large objects (`lo_create`, `lo_import`) are not tenant-scoped and are not used by Strata; PostgreSQL lets any login call them. Where tenants must not share them, revoke `EXECUTE` on those functions from PUBLIC as a cluster administrator.

## Externally provisioned databases and roles

Production and staging use three independently provisioned identities. A cluster
administrator creates logins and the application database before running Strata.

```sql
CREATE ROLE app_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
CREATE ROLE app_operations LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS;
CREATE DATABASE app_database OWNER app_owner TEMPLATE template0;
REVOKE ALL ON DATABASE app_database FROM PUBLIC;
GRANT CONNECT ON DATABASE app_database TO app_runtime, app_operations;
```

Set each login's credential through your provider or administrator's credential
workflow. On a managed PostgreSQL service, confirm that the administrator can create
a restricted login with `BYPASSRLS`. Neither application login owns the database,
schema or any table. Give them no role memberships with administrative authority.
Keep the operations login outside the runtime role's membership graph.

1. Supply the owner URL as `MIGRATION_DATABASE_URL` and the restricted login URL as
   `DATABASE_URL` to `bun strata migrate`. In production and staging the command
   uses the existing owner and database. It applies the migrations and reconciles
   runtime grants. The owner needs schema DDL, ownership of application objects
   and authority to manage the database and schema ACLs. Run privileged extension
   setup separately as an administrator.
2. In the application database, grant the operations role only the access its
   enabled features need. For the built-in workspace lookup, run as the schema
   owner after the first migration:

   ```sql
   GRANT USAGE ON SCHEMA public TO app_operations;
   GRANT SELECT (id, slug, status) ON public.tenant TO app_operations;
   ```

   Add the following grants for each enabled operation. Substitute the corresponding
   names when the application uses custom tables or sequences.

   | Operation                    | Additional privileges                                                                                                                                                       |
   | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Redis failed jobs and replay | `SELECT, INSERT, DELETE` on `failed_job`, `USAGE` on `failed_job_id_seq`                                                                                                    |
   | Outbox delivery and replay   | `SELECT` on `strata_outbox_event`, `SELECT, UPDATE` on `strata_outbox_delivery`                                                                                             |
   | Outbox pruning               | `UPDATE, DELETE` on `strata_outbox_event`, in addition to the outbox grants                                                                                                 |
   | Audit export                 | `SELECT` on `audit_log`, `UPDATE (exported_at)` on `audit_log`                                                                                                              |
   | Workspace creation           | `INSERT (slug)` on `tenant` and `USAGE` on `tenant_id_seq`                                                                                                                  |
   | Initial admin                | `INSERT` and `SELECT (id)` on `initial_admin_provisioning`, `SELECT, INSERT` on `users`, `USAGE` on `users_id_seq`, and `SELECT, INSERT, UPDATE` on `workspace_memberships` |
   | Account encryption rotation  | `SELECT, INSERT, UPDATE` on `strata_encryption_rotation`, `SELECT (id, email, email_lookup, mfa_secret)` and `UPDATE (email, mfa_secret)` on `users`                        |

   `bun strata doctor` warns, and stays ready, while the login lacks a failed-job grant. Every
   command that is refused names the object and the login.

   Grants for commands run once or on demand can be assigned only when needed.
   Grant feature-specific object access after creating or recreating a table;
   avoid broad default DML grants across all application tables. The local Compose
   initializer is intended for a dedicated development database.

3. Start HTTP and workers with `DATABASE_URL` and, for RLS,
   `OPERATIONS_DATABASE_URL`. Boot validates the identity, role attributes and
   the operations lookup on `public.tenant` when it exists. Readiness requires
   the migrated schema and successful workspace lookup access. Generated RLS
   apps set `activeTenantsOnly: true` in `defineApp`, so both checks require
   operations `SELECT` on `id`, `slug` and `status`. Apps using the unrestricted
   built-in tenant lookup need only `id` and `slug` for this check. For SQLSTATE
   `42501`, check schema USAGE and table or column SELECT as the configured
   operations login. For `28P01`, check the operations credential and endpoint.

For apps without RLS, provision only the owner and runtime roles. A developer
command can use the published provisioning helpers when it has separate catalog
administrator credentials. Existing custom login passwords belong to the
administrator or provider's rotation workflow.

### Read-only migration status

`bun strata migrate:status` reads existing migration history using the configured migration login, or the runtime login when no migration URL is set. Use `--json` for JSON and `--check` for a nonzero exit when any entry is pending, missing or changed. Its PostgreSQL connection needs database CONNECT, schema USAGE and SELECT on `framework_migrations`; it does not need schema CREATE, role administration or the authority to grant runtime privileges. The public `getMigrationStatus()` likewise reads existing history. Missing history or insufficient SELECT access produces the database error without creating a replacement table or treating lost history as an empty migration set. An existing empty history table still reports pending migrations. Initialize a new database through an explicit migration command first; investigate unexpectedly missing history instead of recreating it through status.

Boot an explicitly migrated generated app with `bootstrapApp({ migrate: false })`; this also disables automatic local provisioning. Production/staging runtime startup already resolves and validates the pre-existing runtime connection without provisioning. A custom migration requiring an extension, role, database or other privileged object still needs an administrator for that operation: the public runner cannot create privileges its connection lacks.

## Runtime schema CREATE

The shared grant renderer grants `USAGE` on `public`, without adding `CREATE`. Ordinary HTTP/ORM reads, updates/deletes and sequence-backed inserts, failed-job persistence and SQL outbox delivery do not need schema `CREATE`. Their tables, sequences and RLS policies are installed by migrations. Runtime migrations or application-defined DDL do require a separate authorized identity.

Review existing ownership, role memberships and grants to PUBLIC separately. These can confer schema creation privileges even when the application login has no direct grant.

Fresh databases on PostgreSQL 19 or newer (the versions Strata accepts) do not grant schema `CREATE` to PUBLIC and use `pg_database_owner` as the `public` schema owner. A database upgraded or restored from PostgreSQL 14 or earlier may retain the old ACL and ownership. `NOINHERIT` is not proof that a login cannot gain schema privileges: explicit membership inheritance options on newer PostgreSQL, `SET ROLE`, schema ownership, or database ownership through `pg_database_owner` can supply them.

### Inspect the runtime connection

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

Inspect inherited memberships recursively, including `inherit_option` and `set_option`. Schema ACL entries for PUBLIC, owners and parent roles matter as well as the runtime role's direct entry. Migration and runtime identities must be different if runtime DDL is to be denied. If the runtime role owns the database or schema, move ownership to the migration identity: revoking a grant alone does not establish a non-owning boundary.

Recheck effective privileges on a fresh runtime login. Verify that runtime `CREATE TABLE` fails with `42501`, migration DDL succeeds under the owner, sequence-backed inserts/read/update/delete and applicable queue/outbox operations still work, and cross-tenant reads/writes remain denied.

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
	stripe_customer_workspace: { privileges: ['SELECT'], forced: true },
	stripe_webhook_event: { privileges: ['INSERT'], forced: true },
	subscription: { privileges: ['SELECT', 'INSERT', 'UPDATE'], forced: true },
	webhook_deliveries: { privileges: ['SELECT', 'INSERT'], forced: true },
	webhooks: { privileges: ['SELECT', 'INSERT', 'UPDATE'], forced: true },
};
```

Each entry lists privileges from `SELECT`, `INSERT`, `UPDATE` and `DELETE`. `forced`
grants them only while the table forces RLS. `shared` marks a table every tenant may
reach by design, which the isolation check below does not refuse. `null` keeps the
table behind the operations or migration connection. A declared table is managed
like a framework table: its runtime privileges are revoked and granted again on
every run. Framework tables cannot be declared. Declarations apply only to RLS
databases; without RLS every table receives DML.

An undeclared public table with no security policy starts without runtime
access. For shared reference data, use an explicit declaration such as
`countries: { privileges: ['SELECT'], shared: true }`. For relations whose
grants you manage in SQL, place their names in `RLS_UNISOLATED_TABLES` in
both the migration and runtime environment. The framework preserves the
row privileges of undeclared tables; questionable grants cause validation
to reject the transaction. Revoke a grant explicitly if an existing object
should lose access.

The grant batch checks the effective runtime ACL before committing.
Startup and readiness check the deployed schema using the runtime login.
See [tenancy safeguards](./TENANCY.md) for foreign keys and scope limits.

Schema `USAGE` and function `EXECUTE` remain available. Full provisioning,
the grant-only helper and generated init and repeatable SQL use these rules.

The grant helper also removes direct `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` and sequence `UPDATE` (`setval`) privileges. Run schema changes, maintenance and sequence resets through a separate administrative command. Keep migration credentials out of HTTP servers and workers.

### Verify effective privileges

Verify effective privileges using a fresh runtime login, then run real application/worker CRUD and sequence inserts. Check both existing tables and a table created later by the actual migration identity. Apply future-object policy for **each actual object creator**: per-schema defaults add to global defaults, so revoking a per-schema grant cannot cancel a global default grant. The grant helper does not rewrite another creator's defaults, PUBLIC, memberships, ownership or shared policies.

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

The installed generated-app acceptance exercises fresh grants, CLI repair without a pending migration, and the emitted init/repeatable SQL against installed candidate packages. It boots without runtime administrator credentials, uses generated models for tenant CRUD and verifies failed-job persistence through the operations connection. Managed-provider behavior, including Neon, remains unverified.

PostgreSQL references: [table locks](https://www.postgresql.org/docs/17/sql-lock.html), [PostgreSQL 15 public schema changes](https://www.postgresql.org/docs/15/release-15.html), [role membership](https://www.postgresql.org/docs/17/role-membership.html), [RLS scope](https://www.postgresql.org/docs/17/ddl-rowsecurity.html), [table/sequence privileges](https://www.postgresql.org/docs/17/sql-grant.html), [default ACL scope](https://www.postgresql.org/docs/17/sql-alterdefaultprivileges.html).
