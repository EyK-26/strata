# Workspaces

A workspace is one customer's data. PostgreSQL row-level security keeps workspaces apart. Choose it when you create the application:

```sh
bunx create-strata shop --tenancy rls
```

That writes `tenancy: "rls"` into `defineApplication`. It needs accounts and two database logins, see [database roles](database-roles.md).

## Add a workspace table

`bun strata make:resource Project --crud --fields="name:string"` writes the table, the policy and the routes. A migration you write by hand looks like this:

```ts
// src/db/migrations/20270101000000_create_projects.ts
import { defineMigration } from '@getstrata/framework/database';

export default defineMigration({
	name: '20270101000000_create_projects',
	up(schema) {
		schema.create('projects', (table) => {
			table.id();
			table
				.foreignId('tenant_id', 'integer')
				.defaultRaw('app_current_tenant_id()')
				.constrained('tenant');
			table.string('name');
			table.timestamps();
			table.unique(['tenant_id', 'id']);
		});
		schema.enableTenantRls('projects');
		schema.create('tasks', (table) => {
			table.id();
			table
				.foreignId('tenant_id', 'integer')
				.defaultRaw('app_current_tenant_id()')
				.constrained('tenant');
			table.foreignId('project_id', 'integer').constrainedToTenant('projects').cascadeOnDelete();
			table.string('title');
		});
		schema.enableTenantRls('tasks');
	},
	down(schema, _database, context) {
		schema.dropIfEmpty('tasks', context);
		schema.dropIfEmpty('projects', context);
	},
});
```

Each rule matters:

- `enableTenantRls` turns on forced row-level security. A table without a policy gets no access for the application.
- `constrainedToTenant` puts `tenant_id` into the foreign key. PostgreSQL checks foreign keys without row-level security, so a plain key lets one workspace point at another's rows. The parent needs `unique(["tenant_id", "id"])`.
- Never accept `tenant_id` from a request.

You can then use models as usual. A query sees the current workspace only.

## Which workspace a request belongs to

The request's host picks the workspace. By default production serves workspace 1 on the `APP_URL` host and answers 403 elsewhere. To serve more hosts, set `tenants.publicHost`:

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

import auth from './config/auth.ts';

const hosts = new Map([
	['shop.example.com', 1], // the host of APP_URL
	['acme.example.com', 2],
]);

export default defineApplication({
	name: 'shop',
	tenancy: 'rls',
	auth,
	tenants: { publicHost: async (host) => hosts.get(host) ?? null },
});
```

Your function replaces the default, so list the `APP_URL` host too.

Return the workspace id or `null` (403). The host is lower-cased and has no port. Behind a proxy, `X-Forwarded-Host` counts only with `TRUST_FORWARDED_HOST=true` and the proxy listed in `TRUSTED_PROXIES`. That proxy must overwrite the header. In development, `TENANT_DEV_HEADERS=true` lets `x-tenant-id` pick a workspace. Production refuses that setting.

A signed-in request needs an active membership of the workspace, whatever it signed in with. Account and guest routes are the exception.

## Create workspaces and members

A server that starts with no workspace logs a warning naming `bun strata workspace:create <slug>`; requests that need a workspace answer 403 until one exists.

```sh
bun strata workspace:create acme
bun strata auth:provision-admin --email you@acme.test --name "You" --tenant 2 --password-stdin < ./admin-password.txt
```

Pass to `--tenant` the id that `workspace:create` printed. The provisioned account is the owner. Only the first administrator of the application can be created this way, see [deployment](deployment.md#first-administrator). Members have the role `member`, `admin` or `owner`. Owners and administrators need a verified email and MFA to use their rights. Until then a route that needs an ability of the role answers 403 with code `ability_withheld` and says which of the two is missing.

| Request (signed in)                                                                     | Effect                                             |
| --------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /api/v1/workspace/memberships` `{"action":"invite","email":"..","role":"member"}` | Records an invitation, valid 7 days, and mails it. |
| `GET /api/v1/workspace/invitations`                                                     | Lists them.                                        |
| `POST .../memberships` `{"action":"revoke","email":".."}`                               | Removes one.                                       |
| `POST /api/v1/auth/workspace-invitation`                                                | The invited, verified user accepts.                |
| `{"action":"suspend" \| "resume" \| "remove","userId":5}`                               | Manages a member.                                  |
| `{"action":"role","userId":5,"role":"admin"}`                                           | Changes a role.                                    |

Managing needs an owner or admin. Only an owner can invite or change administrators. You cannot change yourself or an owner. A workspace can mail 50 invitations an hour, and one address once an hour. The answer is the same whether or not the address has an account.

## Authorize

In a policy, `isWorkspaceAdmin(user)` from `@getstrata/framework/auth` passes the workspace's owners and admins. Give roles named abilities with `workspaceGrants` in `src/config/auth.ts`, listing `member`, `admin` and `owner`. Roles do not inherit one another's abilities. See [authorization](authorization.md).

## Work outside a request

| Where                              | Use                                                             |
| ---------------------------------- | --------------------------------------------------------------- |
| Command or script                  | `withWorkspace(id, work)`, or `forEachWorkspace(work)` for all. |
| [Schedule](schedule.md)            | `schedule.forEachTenant(...)`.                                  |
| [Job](jobs.md#jobs-in-a-workspace) | `tenantScope: "database"`.                                      |

Each `withWorkspace` call is one transaction. Outside one, commands see no workspace rows.

The cache and rate limits are separate per workspace, and file paths are stored under `workspaces/<id>/`. Set `cache: { tenantScoped: false }` only if all your keys already include the workspace. To stop a workspace, set its `status` to `suspended` in the `tenant` table.

## What row-level security does not cover

- Foreign keys: use `constrainedToTenant`.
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

`migrate` reapplies these grants each time.

## What goes wrong

| Message                                                                                                               | Fix                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `new row violates row-level security policy`                                                                          | You wrote another workspace's id. Leave `tenant_id` to its default. The transaction is rolled back. |
| `Tenant host not found.` (403)                                                                                        | Add the host to `publicHost`, or create workspace 1 with `workspace:create`.                        |
| `Active workspace role required.`, or `Your role in this workspace has the ability workspace:manage, which needs ...` | The user needs that role, a verified email and MFA.                                                 |
| `migrate` rejects a table or view                                                                                     | The application could read it without a policy. Enable row-level security, or declare it `shared`.  |
| A new table gives `permission denied`                                                                                 | Enable row-level security or declare a grant, then run `migrate`.                                   |
