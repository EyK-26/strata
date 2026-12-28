# Database roles

In production the application connects as a login that cannot change the schema. You create the logins and grant them their rights.

| Login      | Setting                   | Rights                                                                            |
| ---------- | ------------------------- | --------------------------------------------------------------------------------- |
| Owner      | `MIGRATION_DATABASE_URL`  | Owns the database and tables. Only `migrate` uses it.                             |
| Runtime    | `DATABASE_URL`            | Reads and writes rows. `NOSUPERUSER NOBYPASSRLS`.                                 |
| Operations | `OPERATIONS_DATABASE_URL` | [Workspaces](workspaces.md) only. A second login with `BYPASSRLS`, same database. |

Never give the server or workers the owner URL.

## Create the logins

Run this as a cluster administrator, then set each password with your provider's tools. Skip the operations login without workspaces.

```sql
CREATE ROLE shop_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE shop_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
CREATE ROLE shop_operations LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS;
CREATE DATABASE shop OWNER shop_owner TEMPLATE template0;
REVOKE ALL ON DATABASE shop FROM PUBLIC;
GRANT CONNECT ON DATABASE shop TO shop_runtime, shop_operations;
```

Then migrate with both URLs set:

```sh
APP_ENV=production MIGRATION_DATABASE_URL=postgres://shop_owner:..@db/shop DATABASE_URL=postgres://shop_runtime:..@db/shop bun strata migrate
```

`migrate` grants the runtime login its rights, every time it runs. With `APP_ENV=production` it needs no superuser. Elsewhere it also creates a missing role, with the password in its URL, which needs one. If your database needs an extension, install it as an administrator first.

## Grant the operations login

`migrate` does not grant it anything. Connect as the owner after the first migration:

```sql
GRANT USAGE ON SCHEMA public TO shop_operations;
GRANT SELECT (id, slug, status) ON public.tenant TO shop_operations;
```

Add what you use:

| For                                         | Grant to `shop_operations`                                                                                                                                                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Failed jobs                                 | `SELECT, INSERT, UPDATE, DELETE ON failed_job`; `USAGE ON SEQUENCE failed_job_id_seq`                                                                                                                                            |
| [Schedule](schedule.md)                     | `SELECT, INSERT, UPDATE ON scheduled_run`                                                                                                                                                                                        |
| Durable events                              | `SELECT ON strata_outbox_event`; `SELECT, UPDATE ON strata_outbox_delivery`                                                                                                                                                      |
| [Pruning](schedule.md#built-in-tasks)       | `SELECT, UPDATE, DELETE` on `sessions`, `api_tokens`, `auth_one_time_tokens`, `auth_passkey_challenges`, `strata_outbox_event`, `failed_job`, `webhook_deliveries`, `stripe_webhook_event`; `SELECT ON strata_outbox_delivery`   |
| `outbox:forget`                             | `UPDATE, DELETE ON strata_outbox_event`; `DELETE ON strata_outbox_delivery`                                                                                                                                                      |
| [Billing](billing.md), to move a link       | `SELECT, UPDATE ON stripe_customer`                                                                                                                                                                                              |
| [Audit export](audit.md)                    | `SELECT ON audit_log`; `UPDATE (exported_at) ON audit_log`                                                                                                                                                                       |
| `workspace:create`                          | `INSERT (slug) ON tenant`; `USAGE ON SEQUENCE tenant_id_seq`; with `--owner`, `SELECT (id, email, email_lookup, is_active) ON users` and `INSERT, SELECT (user_id) ON workspace_memberships`                                     |
| First administrator                         | `INSERT, SELECT (id) ON initial_admin_provisioning`; `SELECT, INSERT ON users`; `USAGE ON SEQUENCE users_id_seq`; `SELECT, INSERT, UPDATE ON workspace_memberships`                                                              |
| The server and workers, with `encryptEmail` | `SELECT (id, email, email_lookup) ON users`                                                                                                                                                                                      |
| [Encryption rotation](encryption.md)        | `SELECT (id, email, email_lookup, mfa_secret), UPDATE (email, email_lookup, mfa_secret) ON users`; `SELECT (id, tenant_id, secret), UPDATE (secret) ON webhooks`; `SELECT, UPDATE` on each of your tables with encrypted columns |

Grant again after you recreate a table. `bun strata doctor` warns about missing failed-job, schedule, event and pruning grants; a refused command names the table and login.

## What the runtime login gets

Without workspaces, `migrate` grants `SELECT, INSERT, UPDATE, DELETE` on every table, plus its sequences. It never grants `CREATE`, `TRUNCATE`, `REFERENCES` or `TRIGGER`.

With workspaces it grants those rights on tables that force row-level security, and on the tables in [`runtimeGrants`](workspaces.md#shared-tables-and-grants). Framework tables get less: nothing on `tenant`, `failed_job` and `scheduled_run`, `SELECT` and `INSERT` on `audit_log` and the outbox tables. Never disable row-level security on a table: the next `migrate` takes the rights away.

The runtime login may also run `strata_create_workspace`, as it cannot write `tenant`. The function creates up to 10 workspaces for any active account id it is given: the database does not know who is signed in, so code that can run SQL as this login can choose the owner. `services.workspaces.create` always names the signed-in account.

It may also run `strata_workspace_members`, which returns the name, address, role and status of the current workspace's members, wherever they registered.

## Startup checks

With workspaces the server refuses to start when the runtime login is `postgres` or `root`, is a superuser, has `BYPASSRLS`, owns a table with row-level security, or can switch to a role that does. The operations login must be another one, on the same host, port and database. Do not set it without workspaces. It warns when the runtime login can create temporary tables; `REVOKE ALL ON DATABASE ... FROM PUBLIC` above prevents that.

Do not put your runtime or operations login into a role that has more rights. Also review grants to `PUBLIC`, `SECURITY DEFINER` functions and views, see [workspaces](workspaces.md#what-row-level-security-does-not-cover).

## Check the rights

As the runtime login, `CREATE TABLE t (x int);` must fail, and with workspaces `SELECT * FROM users` outside the application must show no rows.

## What goes wrong

| Message                                      | Fix                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------- |
| `permission denied for table ...` (42501)    | Grant it, from the table above. For your own table, run `migrate`.         |
| Password rejected (28P01)                    | Check that login's URL.                                                    |
| An existing role has another password        | `migrate` keeps it. Put it in the URL, or `ALTER ROLE` as administrator.   |
| Refusal about the runtime role at startup    | Use a new restricted login.                                                |
| A migration cannot create a role or database | Do it as a cluster administrator.                                          |
| `migrate:status` fails on history            | The login needs `CONNECT`, `USAGE` and `SELECT` on `framework_migrations`. |
