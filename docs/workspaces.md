# Workspaces

A workspace is one customer's data. PostgreSQL row-level security keeps workspaces apart. Choose it when creating the application:

```sh
bunx create-strata shop --tenancy rls
```

Workspaces need accounts and two database logins, see [database roles](database-roles.md).

## Add a workspace table

`bun strata make:resource Project --crud --fields="name:string"` writes the table, policy and routes. By hand, the migration is:

```ts
// src/db/migrations/20270101000000_create_projects.ts
import { defineMigration } from '@getstrata/framework/database';

export default defineMigration({
	name: '20270101000000_create_projects',
	up(schema) {
		schema.createTenantTable('projects', (table) => {
			table.id();
			table.string('name');
			table.timestamps();
		});
		schema.createTenantTable('tasks', (table) => {
			table.id();
			table.foreignId('project_id').constrainedToTenant('projects').cascadeOnDelete();
			table.string('title');
		});
	},
	down(schema) {
		schema.dropIfEmpty('tasks');
		schema.dropIfEmpty('projects');
	},
});
```

`createTenantTable` adds `tenant_id`, which defaults to the current workspace, and forced row-level security. A table without a policy gets no access for the application. Your part:

- `constrainedToTenant` puts `tenant_id` into a foreign key between workspace tables. PostgreSQL checks foreign keys without row-level security, so a plain key lets one workspace point at another's rows.
- A key to `users` is a plain `constrained('users')`: accounts belong to no workspace. Where a column names a member, validate it with [`activeWorkspaceMember()`](validation.md).
- Keep a workspace's own data about a person in a workspace table with a `user_id`, not in `users`.
- Never accept `tenant_id` from a request.

Models then see the current workspace only. A request holds one database connection until its handler ends, so slow calls to other services belong in a [job](jobs.md).

## Which workspace a request belongs to

The host picks the workspace. By default production serves workspace 1 on the `APP_URL` host and answers 403 elsewhere. `tenants.subdomains` serves every workspace on its own subdomain:

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

import auth from './config/auth.ts';

export default defineApplication({
	name: 'shop',
	tenancy: 'rls',
	auth,
	tenants: { subdomains: true },
});
```

The workspace with the slug `acme` is then `acme.shop.example.com` in production, `acme.localhost:3000` in development and `acme.test.local` in tests. The `APP_URL` host stays workspace 1. An unknown or suspended slug and a deeper subdomain answer 403. `APP_URL` needs a domain name, and in production DNS and the certificate have to cover the subdomains. Leave `CSRF_TARGET_ORIGIN` unset: it admits one host. Passkeys fail on custom domains; GitHub sign-in works on the `APP_URL` host only, [SSO](single-sign-on.md) on its callback's.

### Custom domains

For customers' own hosts, give `tenants.publicHost` a function that finds the workspace:

```ts fragment
tenants: {
	subdomains: true,
	publicHost: async (host) => (host === 'orders.acme.com' ? 2 : null),
},
```

It returns the workspace id or `null`. The host is lower-cased and has no port. With `subdomains`, `null` falls through to the subdomain; without it, `null` answers 403, and the function answers for the `APP_URL` host too.

Behind a proxy, `X-Forwarded-Host` counts only with `TRUST_FORWARDED_HOST=true` and the proxy listed in `TRUSTED_PROXIES`. That proxy must overwrite the header.

In development, subdomains of `localhost` reach your machine in most browsers. Outside production, `TENANT_DEV_HEADERS=true` lets an `x-tenant-id` header pick the workspace. Such a request names no host, so routes that mail a link, registration included, also need `subdomains`.

[Members and access](workspace-members.md) says who may call a route and how people join.

## Work outside a request

A [signed link](responses.md#signed-links) belongs to the workspace it was made in, and leads to a host that serves it. The account mails follow the same rule:

1. In a request on a host of that workspace, the request's host.
2. Otherwise the `APP_URL` host, for workspace 1 when that host serves it.
3. Otherwise, with `subdomains`, the workspace's subdomain when it serves that workspace.

Anything else throws, so jobs and commands that link to other workspaces need `subdomains`.

| Where                              | Use                                                             |
| ---------------------------------- | --------------------------------------------------------------- |
| Command or script                  | `withWorkspace(id, work)`, or `forEachWorkspace(work)` for all. |
| [Schedule](schedule.md)            | `schedule.forEachTenant(...)`.                                  |
| [Job](jobs.md#jobs-in-a-workspace) | `tenantScope: "database"`.                                      |

Each `withWorkspace` call is one transaction. Outside one, commands see no workspace rows.

The cache and rate limits are separate per workspace, and files are stored under `workspaces/<id>/`. Set `cache: { tenantScoped: false }` only if all your keys include the workspace. To stop a workspace, set its `status` to `suspended` in the `tenant` table.

To delete one, suspend it, then run `DELETE FROM tenant WHERE id = 2` as the [owner](database-roles.md), again after a deadlock. Its rows go too, audit log and undelivered events included; accounts, files and [failed jobs](jobs.md#failed-jobs) stay. `queue:flush-failed` deletes the failed jobs of all workspaces, `prune` those older than `RETENTION_DAYS`.

## What row-level security does not cover

- Views: create them `WITH (security_invoker = true)`, or they show every workspace.
- `SECURITY DEFINER` functions run as their owner. Revoke `EXECUTE` from `PUBLIC`.
- Large objects are not separated between workspaces. Revoke `EXECUTE` on the `lo_*` functions from `PUBLIC`.
- Sequences: numeric ids have gaps and hint at activity. Use a random public id if that matters.

## Shared tables and grants

A table that every workspace reads, such as countries, is declared in `src/db/runtimeGrants.ts`:

```ts
// src/db/runtimeGrants.ts
import type { PostgresRuntimeGrants } from '@getstrata/framework/migrations';

export const runtimeGrants: PostgresRuntimeGrants = {
	countries: { privileges: ['SELECT'], shared: true },
};
```

Each `migrate` reapplies these grants.

## What goes wrong

| Message                                                                                                               | Fix                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new row violates row-level security policy`                                                                          | You are in no workspace, or wrote another's id. Leave `tenant_id` to its default.                                                                                               |
| `Tenant host not found.` (403)                                                                                        | Check the slug or what `publicHost` returns, or create workspace 1 with `workspace:create`.                                                                                     |
| `Active workspace role required.`, or `Your role in this workspace has the ability workspace:manage, which needs ...` | The user needs that role, a verified email and MFA.                                                                                                                             |
| `migrate` rejects a table or view                                                                                     | The application could read it without a policy. Create it with `createTenantTable`, or declare it `shared`. A foreign key between workspace tables needs `constrainedToTenant`. |
| A new table gives `permission denied`                                                                                 | Create it with `createTenantTable`, or declare a grant, then run `migrate`.                                                                                                     |
