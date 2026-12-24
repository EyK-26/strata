# Tenancy and row-level security

Choose `--tenancy=none` or `--tenancy=rls` when creating an app. The starter records this choice in `src/config/app.ts`.

| Driver | What it does                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `none` | No `tenant` table. Middleware still sets an async-local default tenant (`id` 1). It does not query `tenant` or run `SET LOCAL`. |
| `rls`  | A tenant table and PostgreSQL row-level security. The query transaction sets `app.tenant_id` on its connection.                 |

The starter defaults to `none` with `--yes`. When configuring core directly, set `TENANCY_DRIVER` explicitly. The core default is `rls`.

HTTP handlers and jobs run inside an owned execution. Use
`policy.run(database, { kind: "tenant", tenantId }, work)` with its selected
database session. The tenant scope lasts for the transaction. A nested scope
restores the previous settings when it finishes. On PostgreSQL, the statement
that sets the scope can travel with `BEGIN` in one round trip. It does so once
both statements are prepared on the connection; the first use on a connection,
`prepare=false` (the PgBouncer setting) and nested scopes keep them separate. If
it fails, the callback does not run and the transaction is rolled back.

## PostgreSQL connections for RLS

Use separate logins for request traffic, cross-tenant operations and schema changes.

| Setting                              | Purpose                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL` or `APP_DATABASE_URL` | Ordinary requests, event publication and tenant listeners. Use a restricted login with `NOSUPERUSER NOBYPASSRLS`.                                       |
| `OPERATIONS_DATABASE_URL`            | Tenant discovery, outbox coordination, audit export and explicit operator commands. Use a distinct `NOSUPERUSER BYPASSRLS` login for the same database. |
| `MIGRATION_DATABASE_URL`             | Schema creation, migrations and local provisioning. Keep this credential out of application processes.                                                  |

RLS apps require the operations URL. Leave it unset when tenancy is `none`.
In development the generated Compose initializer creates the operations role.
For other deployments, provision the roles before startup. Create the runtime
login with SQL as `NOSUPERUSER NOBYPASSRLS`. Check the role memberships if
your hosting console provisions logins with elevated privileges. Use a separate
identity to own the schema. Startup reads the live `owns_rls_tables` and
`has_privileged_membership` flags and rejects ownership of RLS tables (including
through membership), and any membership path into a `SUPERUSER` or `BYPASSRLS`
role. This also applies to `NOINHERIT` logins that can use `SET ROLE`.
Custom role inspectors must provide both flags as booleans. Inspect direct and
indirect role membership and ownership. Startup rejects missing or malformed
role evidence.

The migration command grants runtime data access to tables with forced RLS,
plus a small set of framework tables used by health checks and SAML replay
protection, and the tables the application declares in its runtime grants. A
generated app declares outbound webhook dispatch and Stripe event idempotency
there (`INSERT` only on `stripe_webhook_event`, so the runtime can record an event
id but never read the table). It keeps `failed_job`, `tenant` and
`initial_admin_provisioning` behind the operations or migration connection. Audit and outbox writes remain part of the selected
tenant transaction. Worker coordination, queue failure recovery and audit
export use the operations connection. Add a policy before a migration
introduces a new tenant-owned table. A table with row security enabled or a
policy is tenant-owned: while it does not force RLS (`NO FORCE`, or RLS disabled
with its policies left in place) the next migration run revokes every runtime
privilege on it, including your own grants, until `FORCE ROW LEVEL SECURITY` is
restored. Other application tables start without runtime access and keep the
grants your own migrations write, such as `GRANT SELECT` on a shared lookup
table. See the object grants and application runtime grants in the provisioning guide
for the exact rules.
[PostgreSQL provisioning](./POSTGRES-PROVISIONING.md)

Schema grants are validated atomically. Migration checks, runtime boot and
readiness inspect public tables and relations reachable through runtime role
privileges. A public relation that runtime can read or write must force RLS,
be a security-invoker view, or be explicitly shared. Declare managed tables
that everyone may read in `runtimeGrants` with `shared: true`. For a view or
relation whose grants you manage in SQL, list its name in
`RLS_UNISOLATED_TABLES` in the migration and runtime environment. These
declarations establish shared ownership even when a relation uses a custom
workspace column. Use `null` to withhold runtime grants from managed tables.

A command boot exposes `app.operations` for explicitly authorized system work.
Ordinary application code uses `app.invoke`. HTTP handlers and workers have no
public operations invocation. A tenant-scoped job uses the ordinary connection
even if a system process scheduled it.

Pass values as parameters whenever you execute hand-written SQL. The runtime
connection is trusted to set transaction-local tenant context, so callers must
keep SQL statement text under application control. Generated serial IDs share
a sequence across tenants. Use a separate public identifier if your application
needs to conceal aggregate allocation patterns.

### What row-level security does not cover

Policies filter what a query reads and writes. PostgreSQL does not apply them to:

- **Foreign keys.** A single-column key such as `comments.task_id REFERENCES tasks(id)` is
  checked against every tenant's rows. One tenant can then point a row at another
  tenant's task, learn from the error whether an id exists, have its rows deleted by
  the other tenant's `ON DELETE CASCADE`, or block that tenant's deletes. Use a
  tenant-scoped key, `FOREIGN KEY (tenant_id, task_id) REFERENCES tasks (tenant_id, id)`:
  in the schema builder, `table.foreignId('task_id').constrainedToTenant('tasks')`.
  The parent needs `UNIQUE (tenant_id, id)`; tables from `make:model -m` in an RLS
  application and from `make:module` in an RLS app have it. Pivot tables need the same key on both sides.
  The schema check compares the actual PostgreSQL foreign-key column pairs between
  forced-RLS tables in `public` when both tenant columns are known.
  `enableTenantRls` records custom tenant columns in the policy comment. For a
  hand-written policy, the convention is `tenant_id` or a `tenant_isolation`
  policy comment of the form `strata:tenant-column=workspace_id`.
  A `belongsTo` generator also reads these comments. Where a migration applies
  row-level security to a table without naming a tenant column, in a loop or
  under a policy of another shape, declare a table that every workspace shares with
  `COMMENT ON TABLE countries IS 'strata:shared'`. It affects only generation:
  it changes no policy, and a policy or column the generator can read wins.
  Models whose relationship intentionally crosses ownership domains can declare
  this decision with `COMMENT ON CONSTRAINT ... ON ... IS 'strata:cross-domain'`.
  Review the relationship's application policy and cascade behavior before using
  the exception. The check cannot establish a relationship's intended ownership,
  inspect function bodies, or infer tenant columns or policies in other schemas.
- **Views** run with their owner's rights unless they are created
  `WITH (security_invoker = true)`. A migration owner's view over a tenant table shows
  every tenant's rows.
- **`SECURITY DEFINER` functions** run as their owner. PostgreSQL grants `EXECUTE` on
  new functions to PUBLIC, so the runtime role can call one. Keep such functions away
  from tenant tables, or revoke `EXECUTE` from PUBLIC and grant it deliberately.

The migration grant step refuses a `tenant_id` view without `security_invoker` or a
materialized view that the runtime role can read (see above). It cannot inspect
foreign keys or function bodies.

## Generated applications

With `--tenancy=rls` the generated schema creates a tenant directory and
`workspace_memberships`. Each identity has a provisioning home in
`users.tenant_id`. User creation supplies this ID explicitly. Reassign or
remove the users before deleting their home workspace. Deleting a user removes
their sessions, one-time tokens and API tokens. A session or one-time token
stores its owner's home workspace for indexed tenant listings. PostgreSQL
derives it when the credential is created and updates it with an account move.
The development seed creates the default tenant when the directory is empty.
Generated user and credential tables enable and force row-level security. Add a tenant key
and a policy to each tenant-owned application table. The framework checks the
live login when it opens the runtime pool. Health checks read schema readiness
without returning tenant data.

## Authentication before tenant resolution

The framework resolves the credential before it can establish a tenant. The
authentication directory uses an identifier-scoped lookup for the relevant
session, token or account. It then loads the user by ID. Keep the explicit
identifier predicates on those queries.

With the framework's accounts under row-level security, a request with a session
cookie or an API token runs its session or token lookup, its user lookup and
its membership lookup in one transaction on one connection. Each lookup sets
its own identifier, which replaces the one before, and no tenant is set. The
tenant lookup, your `resolveTenant`, public-tenancy and workspace-selection
hooks and the route's tenant transaction come after it has committed, so the
request never holds a second connection while it is open.

That transaction commits when the request is then refused, so the last-used time
of the session or token is recorded. A lookup that fails rolls it back. Basic
credentials, whose one-time codes and recovery codes are consumed as they are
accepted, SCIM credentials, verified-tenant routes and a `metadata` factory of
your own, including one that wraps the framework's lookups or hands them a
`policy` or `database` of its own, give each lookup its own transaction.

The approved host selects a workspace. Business routes require an active
membership there, and tokens with workspace abilities only carry those
abilities on the issuing workspace. Sessions and recovery secrets belong to
the shared identity.

Account routes declare `identity: true`. They admit a signed-in identity without
an active membership and reach account data alone. Guest routes
(`auth: 'guest'`) need no membership either, because they serve only anonymous
visitors. Every other route requires an active membership. A signed-in account
without one is a normal state: it can sign out, confirm its password, manage MFA
and accept an invitation, and pages that need membership answer 403 with the
signed-in layout.

Each `workspace_memberships` row records one user, one tenant, a role
(`member`, `admin` or `owner`) and a status (`invited`, `active` or
`suspended`). Public registration creates an identity and may send email
verification. Membership comes through a separate invitation and acceptance.
Applications that intentionally admit public sign-ups to a workspace can pass
`workspace: "invite"` to `workflows.register`. This creates a pending invitation
in the same transaction. The new account must still verify its email and
accept the invitation. The first administrator provisioning command assigns an
active owner membership through the operations connection.
Use the current organization role for workspace policies. Elevated roles
require verified email and MFA. The request keeps the ordinary platform role
`member`. In `src/config/auth.ts`, add named abilities to `workspaceGrants`
for each role, including owners. Roles do not inherit one another's extras.
The starter gives verified owners and admins with MFA `workspace:manage`
in addition to ordinary member abilities. Wildcards are rejected.
A module grants its own abilities to workspace roles with `abilities.workspace`
instead, so adding it needs no edit to `src/config/auth.ts`. A module names the
least role that receives a grant: `workspace.admin` reaches administrators and
owners, `workspace.owner` owners only, and the module's `member` abilities reach
every workspace role. Boot adds them to `workspaceGrants` and refuses an ability
that both the module and `workspaceGrants`, or two modules, declare. An
application whose tenancy is `none`, or whose auth defines no `workspaceGrants`,
refuses module workspace grants at boot. Conversely, an application with
`workspaceGrants` refuses a module's top-level `abilities.admin`: its requests carry
workspace roles' grants, never the platform admin role's, so the grant would reach no
one. The boot error names the module; declare those abilities under
`abilities.workspace.admin` (administrators and owners) or `abilities.workspace.owner`
(owners only). A custom `auth.create` receives them as `moduleAdminGrants`.
Opaque token issuance uses this same policy. Requests intersect the stored
scopes with current grants, so a downgrade takes effect immediately.
Restoring membership cannot enlarge the original token scopes.

Inside a trusted tenant transaction, use the helpers from
`@getstrata/bootstrap/membershipService`. Call `changeWorkspaceMember` with
the authenticated actor and the desired action. An owner may change another
member's role. Use `acceptWorkspaceInvite` with the signed-in, verified
account under its identified-account policy, as the generated accept route does.

A request that stores another account's id, an assignee for instance, checks it with the
`activeWorkspaceMember()` database rule from the same module. It accepts the id of an account with
an active membership of the current workspace and refuses everything else with one message. Account
ids are integers. The rule exists only for workspace (RLS) tenancy, so generators omit it with
`--tenancy=none`. It takes no row lock: an application whose write must not outlive the membership
selects that `workspace_memberships` row `FOR SHARE` in the same transaction.

The rule checks membership of the workspace, not whether the account can sign in. Deactivating an
account (`users.is_active = false`, which SCIM `active=false` and SCIM `DELETE` do) revokes its
credentials but keeps its memberships `active`, so the rule still accepts it. An application that
needs members who can sign in suspends the membership as well (`{ "action": "suspend", userId }`,
below) and resumes it on reactivation: SCIM does neither. Only an owner can suspend an admin, so a
deactivated admin stays accepted until an owner suspends them. An owner's membership cannot be
suspended and the `role` action cannot change an owner's role, so a deactivated owner stays accepted
until ownership is transferred, which is a separate operation.

The generated API accepts membership changes on `POST /api/v1/workspace/memberships`
with `workspace:manage`.

- `{ "action": "invite", "email", "role"? }` records an invitation for that email.
  The role is `member` unless an owner asks for `admin`. The answer is always 202
  with the same body, whether or not an account exists and whether or not the email
  was invited before, so it discloses nothing about accounts. Only an owner can
  replace a pending `admin` invitation; others get 403.
- `{ "action": "revoke", "email" }` withdraws a pending invitation.
- `{ action, userId }` changes a member: `suspend`, `resume`, `remove` or `role`
  (with `role: "member" | "admin"`).

`GET /api/v1/workspace/invitations`, also with `workspace:manage`, lists the pending
invitations as `{ invitations: [{ id, email, role, invitedAt, expiresAt }] }`.
`{ "action": "revoke", "invitationId" }` withdraws the invitation with that `id`. Use
it for an invitation listed with `email: null`, whose address the current keys cannot
read.

An invitation expires after seven days. Expired invitations are removed when the
workspace next invites or lists, and when the address accepts.

Every invitation is emailed to the address, whether or not it has an account. The
message names the workspace and asks the recipient to sign in or register with that
address and accept. It is sent after the invitation commits, without a queue of its
own. One address is mailed at most once an hour, also after a revocation, and a
workspace can mail 50 addresses an hour; further new addresses get 429. When the mail
driver refuses the message, the failure is logged, the answer stays 202 and the
invitation stands. Inviting the address again sends after five minutes; until then
the refused message still counts toward the workspace's limit. A queued mail driver accepts the message and handles later failures
itself.

To join, the invited account signs in on the workspace's host, or registers there
first, fetches a new CSRF token from `GET /api/v1/auth/csrf` (cookie sessions),
verifies its email and calls `POST /api/v1/auth/workspace-invitation`. The call
accepts only an invitation for the account's own current email and answers 404
otherwise. An invitation does not restore a suspended member. Removing a member voids
the invitations that account could accept which were recorded before the removal. That
follows the account, not the person, so when you remove a member also revoke any
invitation to another address of theirs. Accepting consumes the invitation and creates
the membership in one statement, so a revocation that commits first wins.

The workspace stores invitations by email lookup (`workspace_invitations`), never
by account, so inviting reads nothing about accounts in other workspaces. The address
is kept too, stored the way account emails are (encrypted when field encryption is on). The
account's own identity operation matches the invitation under row-level security.
Turning field encryption on and rotating the lookup key void pending invitations.
`encryption:rotate` does not re-encrypt pending invitation addresses: after rotating,
keep the previous key for the seven days an invitation lasts, or revoke pending
invitations first. Listing never removes a live invitation: one whose address the
current keys cannot read is listed with `email: null` and reads again once the keys are
restored, or can be revoked by its `id`. One that reads but was recorded under another
lookup key is listed with its address and is revoked by `id` as well.

`GET /api/v1/auth/me` shows the platform role, workspace membership role,
effective workspace role and the current credential's abilities.

To suspend a whole workspace, set `tenant.status` to `suspended` using the
operations connection. The generated resolver admits only rows with
`status = 'active'`. Set the status back to `active` to reopen the workspace.
In-flight work that already established the workspace can finish.

### Dispatching workspace jobs

In an RLS app, dispatch through the normal application queue. Strata signs
the job name, payload and active workspace ID when you dispatch, including
from a durable event listener. The worker looks up the current workspace
on each attempt. A retry preserves the original workspace. Use
`context.withTenantDatabase` for short transactions, or declare
`tenantScope = 'database'` for one transaction covering the entire attempt.
The latter supplies `context.tenantDatabase` and refuses unscoped work.
A job dispatched without a workspace runs as an application system job.

This automatic handoff conveys workspace ownership only. Authorize the
operation before dispatch and recheck permissions for user-dependent work.
Configure the same application prefix and token pepper on producers and
workers. Strata derives a separate signing key for the queue. Changing the
prefix or rotating the pepper invalidates outstanding signatures. Drain
queued and failed jobs before either change. Supplying a custom
`queueIdentity` replaces automatic signing with your own admission policy.

For a user-authorized job configure `queueIdentity.handoff` at boot using
`createQueueHandoff` from `@getstrata/core/queue/createAppQueue`. Use
`createIdentityQueue` to sign the selected tenant and principal from the
established request. Carry the account `id`, `authVersion`, current `abilities`
and any `tokenId`. Allow unsigned application jobs only by name in
`queueIdentity.systemJobs`; the framework's own jobs (`SYSTEM_JOB_NAMES`) are
always admitted. Keep system actors separate from user actions.

For example, set `queueIdentity` with a dedicated application key and stable audience:

```ts
import { createQueueHandoff } from '@getstrata/core/queue/createAppQueue';

const queueIdentity = {
	handoff: createQueueHandoff({ key: queueSigningKey, audience: 'orders' }),
	systemJobs: ['orders.expire'],
};
```

Pass `queueIdentity` to `defineApp`. Obtain `queueSigningKey` from your deployment
secrets and use the same bytes and audience in all producers and workers.

Inside an ordinary job handler pass its verified context to the following
helper. A command supplies its trusted principal and tenant alongside its
database and policy ports. Never take authority from an action payload.

```ts
await runWorkspaceAction(
	context,
	workspace,
	{
		role: 'admin',
		ability: 'workspace:manage',
	},
	(tx, actor) =>
		changeWorkspaceMember(tx, actor, {
			action: 'invite',
			emailLookup: services.accounts.emailIdentifier(email),
			storedEmail: services.accounts.emailColumns(email).email,
			role: 'member',
		}),
);
```

The helper records the invitation and returns whether the address is due an email. It
sends nothing: only the membership route emails invitations. Here `services` is the
application's account services and `workspace` is the same `createWorkspacePolicy` instance used for HTTP.
The helper owns the tenant transaction and locks the live account, optional
token and membership through the write. Use an ordinary job context so the helper can open a short scoped transaction.

## Default tenant for anonymous requests

Unauthenticated requests such as login, registration and CSRF use the approved host mapping. The default tenant is `1`.

Anonymous tenant selection is independent of public-read admission. `FEATURE_PUBLIC_READS` never enables tenant headers. Explicit development selection requires `TENANT_DEV_HEADERS=true` and a non-production environment; production/staging reject that flag. A selecting `x-tenant-id` header must be a canonical positive integer (`7`, not `07`, `7abc`, `0`, `-1` or `1e1`); any other value answers 400 instead of falling back to the default tenant. The same rule applies to the header an authenticated request sends, which must also name the account's own tenant (403 otherwise). See the trusted public tenancy contract below.

## Background jobs

Jobs touching RLS tables must establish a fresh owned execution from a trusted actor/tenant envelope, then use its explicit scoped policy and selected session. A tenant ID in arbitrary queue payload data is not trusted identity. Authenticated queue handoffs bind the application audience, job name and payload; unsigned system work requires an explicit execution policy. Do not inherit a closed HTTP scope or leftover pooled tenant/bypass settings. Execution envelopes name a tenant by id only (`tenant: { id }`, a `TenantRef`); a `slug` or any other field is rejected at admission. A job whose verified envelope carries a tenant id has that tenant resolved through the application's `resolveTenant` before the attempt starts, and runs inside the resolved `TenantContext`, as HTTP requests and outbox listeners do. The lookup is a privileged read, because under RLS no tenant scope exists yet. If the tenant cannot be established, the attempt fails before the job is constructed. A missing or mismatched tenant, or an answer that cannot be copied (a throwing property getter, or metadata `structuredClone` rejects), is recorded as a failed job at once. A resolver that throws is retried within the queue retry policy, then recorded. `context.tenant` is a frozen copy of the resolved `TenantContext`, so later changes to the resolver's object (a cached one, for example) cannot move the running job to another tenant. Outbox listeners get the same copy. Tenant-aware services such as the cache partition and throttles therefore apply to it. Tenant-signed jobs receive no unscoped session. With a configured policy, use `await context.withTenantDatabase(work)` for a short transaction restricted to that verified tenant. Keep external calls outside the callback. A retry resolves the tenant again and opens fresh transactions. System jobs without a tenant get the application session and run outside the caller's tenant cache partition, including inline dispatch.

To have the framework do that for a whole job, set `tenantScope = 'database'`:

```ts
class RebuildReport extends Job<{ reportId: number }> {
	override readonly tenantScope = 'database';

	override async handle(payload: { reportId: number }, context?: JobContext) {
		const tx = context!.tenantDatabase!; // scoped to the job's verified tenant
		await tx.execute({
			text: 'UPDATE reports SET stale = false WHERE id = $1',
			params: [payload.reportId],
		});
	}
}
```

- Each attempt runs inside `runWithTenantDatabase` for the job's verified tenant, and the job receives that transaction as `context.tenantDatabase`. The unscoped `context.database` is not provided, so a tenant query cannot run unscoped by mistake.
- The attempt is one transaction: its writes commit together or roll back together, and a retried attempt starts clean. Keep such jobs short, and avoid slow external calls inside them, since the transaction holds a connection for the whole attempt.
- A scoped job dispatched without a tenant fails and is recorded as a failed job.
- Like `runWithTenantDatabase`, it needs PostgreSQL row-level security (`tenancy: 'rls'`).

The generated `webhook.dispatch` job reads its subscription and records the delivery through `context.withTenantDatabase` when a tenant dispatched it, and through the job's owned `context.database` otherwise. A blocked outbound URL is recorded as a failed delivery and retried within the queue's bound; it never fails the write that dispatched it, because dispatch happens after commit.

Owned session transactions defer after-commit model effects until durability. A throw drops those events. Re-entering a same-tenant scope on an active connection uses a SQL savepoint and restores the outer tenant, bypass, and bypass-identifier settings. Switching tenants inside an active transaction is rejected. Await sibling scopes sequentially. An exception converted to an HTTP error response by framework error handling rolls the open transaction or savepoint back; a normal 4xx return does not. See [DATABASE.md](./DATABASE.md) and [INTEGRATIONS.md](./INTEGRATIONS.md#outbound-webhooks).

## Tenant context shape

`TenantContext` is `{ id, slug, metadata? }`. It has no index signature: put application
fields (plan, region, locale) in `metadata`, which your `resolveTenant` fills from the
tenant row. HTTP keeps only these three fields when it snapshots the resolved tenant.

## Tenant-scoped cache

When RLS is enabled, the cache is partitioned by tenant by default. A `tenancy: 'none'` application keeps one shared cache: HTTP runs as its single tenant while commands and jobs run outside it, and partitions would hide their invalidations from each other. `createCacheStore` wraps every driver
(array or Redis) in a `ScopedCacheStore`. On each call it resolves the active tenant
from the tenant context that middleware, owned executions and the outbox worker set.
Keys, tags and prefix invalidations are qualified as `tenant:<id>:…`, so one tenant
can neither read nor flush another tenant's entries. Application-wide keys and tags are
stored under their own `global:` namespace, so a global key that happens to spell
`tenant:5:report` is still application-wide, not tenant 5's `report`. This applies to
`cachedJson` too.

- Work with no tenant context, such as boot, CLI commands and system jobs, uses the
  application-wide cache, which no tenant can reach.
- A tag flush made outside any tenant reaches the tag in every partition, so a system
  write (a command, a scheduled task, a seeder) cannot leave tenant copies stale. A flush
  inside a tenant reaches only that tenant. Key and prefix invalidations stay within the
  current partition.
- Inside a tenant, `clear()` removes only that tenant's partition. Outside any tenant,
  `clear()` removes every entry, all tenants included. `size()` always reports the
  whole store.
- Automatic model-cache invalidation records the writer's partition in the
  `cache.invalidate-tags` job payload as `scope`. The system job flushes that partition
  through `runInCacheScope`, even though the system job carries no tenant context.
  A payload must carry `scope` (`null` outside any tenant); the job rejects one without it.
- A scoped entry stores each application tag twice (in its partition and as a
  cross-partition alias) plus one membership tag. Every driver allows 32 tags per entry,
  which leaves 15 application tags per scoped entry.

Commands and scheduled tasks are application-wide work: they run outside any tenant, even
when the execution envelope names one. To do per-tenant work in a command or scheduled task,
import `runWithTenantDatabase` from `@getstrata/core/tenant/tenantDatabaseScope` and
call it with `(database, policy, tenant, work)`. It establishes the tenant database scope and the tenant context together, so cache reads and
writes inside it use that tenant's partition. Without it, they use the application-wide
cache.

A command or job whose envelope has a system actor and no tenant
(`{ kind: 'command', actor: { kind: 'system', policy: 'reports.nightly' } }`, or
`kind: 'job'` in a scheduled task) may enter any tenant, one after another:

```typescript
await app.invoke(
	{ kind: 'command', actor: { kind: 'system', policy: 'reports.nightly' } },
	async ({ database, policy }) => {
		for (const tenant of tenants) {
			await runWithTenantDatabase(database, policy, tenant, (tx) => buildReport(tx));
		}
	},
);
```

Each scope is its own transaction. Entering a different tenant inside another tenant's
transaction is refused. An envelope that names a tenant, a request, and an execution
without a system actor can enter only the envelope's tenant (`Established tenant identity
mismatch.`).

To share one cache across tenants, opt out: `defineApp({ tenantScopedCache: false })`,
or `tenantScoped: false` for `createCacheStore`/`createCacheBindings`. Do this only if
every key and tag your application uses is already tenant-qualified or genuinely
global. If code must target a known partition, wrap it in
`runInCacheScope(tenantCacheScope(tenant), work)` from
`@getstrata/core/cache/tenantCacheScope`. Pass `null` instead to target the
application-wide cache.

### Application metadata and quota policies

Core tenant context requires only `id` and `slug`. Optional `metadata` is trusted application data (`Readonly<Record<string, unknown>>`); core does not interpret plans, regions, prices or entitlements. `resolveTenant(id)` selects only identity columns, so new generated tenant tables need no commerce columns. Additional context fields are opaque extensions; the default resolver does not load them.

With tenancy enabled, bind `CORE_TENANT_RESOLVER_TOKEN` from `@getstrata/core/contracts/serviceTokens` to an asynchronous application resolver before constructing routes. The kernel uses it after authentication selects the tenant ID. It must return that same ID; null produces 403 rather than falling back to a different tenant, and returning another identity is rejected. Direct middleware callers can pass `createTenantMiddleware({ resolveTenant })`. Resolve metadata from trusted persistence, never a caller-supplied plan/entitlement header. The resolver cannot change tenant selection, public-access policy, RLS or membership checks. Single-tenant `TENANCY_DRIVER=none` retains the synthetic default identity. Durable outbox workers have their own `resolveTenant` option; supply the same application resolver there when listeners require metadata.

Bind `CORE_THROTTLE_QUOTA_POLICY_TOKEN` to a synchronous `ThrottleQuotaPolicy` for the kernel's throttled API routes, or pass `quotaPolicy` directly to `createThrottleMiddleware` / `createMemoryThrottleMiddleware`:

```ts
import { CORE_THROTTLE_QUOTA_POLICY_TOKEN } from '@getstrata/core/contracts/serviceTokens';

container.set(CORE_THROTTLE_QUOTA_POLICY_TOKEN, ({ tenant, maxAttempts }) => {
	return tenant?.metadata?.entitlement === 'education' ? 240 : maxAttempts;
});
```

The policy receives the request, current tenant, framework-resolved user/token/client identity, registered route template (or `__unmatched__`) and configured base limit. It returns a non-negative safe integer: zero denies every request. Missing/unknown metadata should use an application-defined conservative limit. The policy runs before store consumption; invalid results or exceptions produce a secret-safe 503. Keep it fast and synchronous: load metadata in the trusted tenant resolver, rather than making provider calls in the policy. The fixed window (`decaySeconds`) and bucket namespace/tenant/method/route/identity remain framework mechanisms. Changing a quota does not reset its current counter. Redis increment and expiry stay atomic; Redis failures still produce 503 without a local fallback. All replicas must deploy the same policy and window configuration.

Kernel login, registration and SCIM protections retain their dedicated configured limits; the API quota token does not loosen them. Explicit local throttles can use the same policy, but retain their existing process-local storage semantics; bounded storage and normalized local bucket identities are a separate follow-up.

Redis throttles apply no implicit plan multipliers: plan-based limits come from an application policy and metadata resolver. Generated tenant seeds insert only the slug.

### Bounded process-local throttles

The memory throttle store uses a fixed window for each scope and window length. Each pair retains up to 10,000 hashed identity buckets by default (`maxBuckets`, configurable from 1 to 1,000,000). Each attempt prunes up to 32 expired buckets (`pruneBatchSize`, from 1 to 1024) plus its own expired entry. Expiry uses a monotonic clock. The store needs no background timer. Windows must be finite, non-negative and at most 2,147,483,647 milliseconds.

A full store rejects new identities with the framework's 503/Retry-After response, except for the kernel's API limit: there, later identities share one overflow bucket per limit, sized for `overflowIdentities` identities (default 100), and past 1,024 distinct limits per window it answers 503. Login, registration and SCIM never overflow, so a flood of identities cannot raise the attempts allowed against one account. Existing identities keep their counters, including lockouts: eviction of live buckets would allow identity flooding to reset those limits. Bounds apply per scope (API, login, registration, or a custom `keyPrefix`) and window length within a store, at most 64 such pairs per store; a middleware with its own store has its own bounds. Expose `stats()` for retained bucket count, last bounded pruning batch and disposal state; call `dispose()` to clear owned state and reject subsequent use. These stores remain local to one process and do not provide cross-replica rate limits.

Local and Redis throttles group attempts by application namespace, tenant, method, registered route and trusted identity. Unknown paths share `__unmatched__`. Login attempts also use normalized email. SCIM counts a bearer token that resolves to a tenant under that tenant and a hash of the token. A missing token, or one that resolves to no tenant, is counted under the client address, so guessed tokens share one bucket per address instead of creating a bucket per guess.

### One throttle store per application

HTTP kernels in one application share a throttle store. The application opens it on first use and closes it at shutdown. Set `REDIS_URL` to share limits across replicas. Without Redis the application uses one bounded memory store. API, login, registration and SCIM limits have separate scopes within the store. A standalone kernel owns its own store.

A throttled route counts each request once. The kernel applies the API limit after authentication and tenant selection and before the business invocation opens its transaction, so a refused request does no tenant work and the quota policy sees the request's tenant. API routes declared through `kernel.route(handler)` (or `{ surface: "api" }`), `kernel.routes(map)` and API module routes are throttled; nesting them does not count a request twice. All routes retain CSRF protection unless explicitly exempted. Standalone `throttle: "login"` or `throttle: "register"` uses its credential quota; a surrounding API route or API module also applies the API quota. An application names its own limits with `defineThrottles({ uploads: { maxAttempts: 10, decaySeconds: 60 } })` (from `@getstrata/core/http/throttleMiddleware`), registered under `CORE_HTTP_THROTTLES_TOKEN` (from `@getstrata/core/contracts/serviceTokens`), and selects one with `throttle: "uploads"`. A named throttle replaces the API quota on its route and counts per route, tenant and caller under its own `route-throttle:<name>` key prefix, so it never shares counters with the API, credential or SCIM limits. The kernel reads the registered limits once, on the first route that names one; an unregistered name fails when the route is declared. `login` and `register` are reserved: they keep their limits and storage keys. IPv6 clients count per /64 prefix. IPv4 clients, and IPv4 carried in IPv6 (mapped `::ffff:0:0/96` or NAT64 `64:ff9b::/96`), count per IPv4 address; other addresses in `::/64` count per address.

The generated kernel registers disposal with its application context, after HTTP drain and telemetry flush. Custom disposable throttles can join that lifecycle through `kernel.ownThrottle(throttle)`. Generated SCIM routes use `kernel.scimThrottle()` for registration. Direct kernel users without an application context call `kernel.dispose()`, and direct middleware users call `dispose()` themselves.

Distributed throttles do not fall back to memory during a Redis outage.

### Distributed throttle ownership

Redis throttles use one atomic increment and expiry operation. The SCIM limiter looks up a valid token’s tenant before authentication enters its RLS scope. Unrecognized credentials are counted per client address outside any tenant. SCIM has a separate quota and returns JSON with status 429 at the limit. Malformed counters, connection failures and command timeouts return 503 with `Retry-After`.

For standalone SCIM middleware, `createScimThrottleMiddleware()` accepts `commandTimeoutMs`, `redisClient` and `keyPrefix`. You can also supply an existing `store`. Disposing the middleware leaves an injected store or client open for its owner to close. When the application shuts down, it drains admitted HTTP requests before closing its resources.

Use the same application namespace and bucket configuration on every replica. The default SCIM key prefix is `scim-throttle`.

## Trusted public tenancy and public-read admission

`kernel.route(handler, { surface: "web", auth: "public-read", allowAnonymous: true })` and `kernel.route(handler, { auth: "public-read", allowAnonymous: true })` explicitly admit public HTML/JSON reads. Omit the option to use the exact-string `FEATURE_PUBLIC_READS=true` default policy; set `allowAnonymous: false` to require authentication regardless of that default. JSON routes still compose the normal API group, and writes/admin routes retain their authentication, CSRF, ability and policy checks. Public-read admission does not authorize arbitrary business resources.

When tenancy is enabled, pass `publicTenancy` to `defineApp` in your generated app's `src/bootstrap/createApp.ts`. For example, supply an explicit map of approved hostnames to existing tenant IDs:

```typescript
const approvedDomains = new Map([
	['catalog.example.com', 1],
	['outlet.example.com', 2],
]);

const { bootstrapApp, createApp, createAppServer } = defineApp({
	...appDefinition,
	publicTenancy: {
		resolveTenantId: async (hostname) => approvedDomains.get(hostname) ?? null,
	},
});
```

The same `PublicTenancyOptions` contract supports an application-owned lookup service. In `defineApp`, HTTP admission and `CORE_PUBLIC_TENANCY_TOKEN` use the same configured resolver or production default. That default maps only the `APP_URL` host to tenant 1, so a production boot (and `bun strata secrets:check`) with tenancy on and neither `publicTenancy` nor `createPublicTenancy` prints a warning saying so. A generated RLS app ships a `createPublicTenancy` in `src/bootstrap/createApp.ts` that states this mapping in production; extend its map with your hostnames.

For per-boot configuration, pass a synchronous `createPublicTenancy({ environment, invoke })` factory to `defineApp`. It receives the validated boot environment and can capture `invoke` for later lookups in its returned `PublicTenancyOptions`. Call `invoke` from `resolveTenantId` when handling a request. An HTTP disconnect or a caller-supplied abort signal cancels the lookup. Outside HTTP, cancellation uses the caller-supplied signal and application lifecycle. Each boot captures its own resolver; proxy trust comes from that boot's `TRUSTED_PROXIES` and `TRUST_FORWARDED_HOST`. If the factory returns `undefined`, the boot uses the static `publicTenancy` object when supplied, then the ordinary environment defaults. When the factory supplies a resolver, that resolver handles every lookup for the boot.

The application owns the approved-domain directory, its uniqueness, administrative changes and persistence. The framework passes only a normalized hostname (case folded, IDNA encoded, one terminal dot removed, port omitted), validates the positive safe-integer identity, then uses the ordinary tenant resolver and RLS scope. Use the exported `normalizeTenantHostname` for domain storage. Unknown hosts or missing tenants return 403, with no default-tenant fallback. Resolver outages propagate through the normal error boundary and never select another tenant. Production/staging anonymous requests without a public resolver are denied, including login pages; single-tenant `TENANCY_DRIVER=none` retains its existing synthetic identity.

The native server records the immediate socket peer separately from the forwarded/client address. `X-Forwarded-Host` is believed only when `TRUST_FORWARDED_HOST=true` and the socket peer is listed in `TRUSTED_PROXIES` (addresses or CIDR ranges, maximum 128; the same list that names the client address). Listing a proxy for client addresses alone does not let it choose the host. Absent/unknown peers, `TRUSTED_PROXY_HOPS` and untrusted forwarded headers cannot affect selection. A trusted proxy must overwrite that header with a single original authority, reject unexpected public hosts at ingress, and restrict backend reachability. Comma-separated/malformed forwarded authorities fail closed. The `Forwarded` header is not a host-trust input. Custom transports must set `RequestMeta.ipAddress`, `RequestMeta.peerAddress` and `RequestMeta.forwardedHostTrusted` from their actual socket (`createProxyTrust` computes the first and last); never derive the peer from a header. Missing peer metadata never grants proxy trust. Unix socket transports can use a preserved direct Host without forwarded-host trust.

Host selection applies to signed-in requests as well as anonymous requests. Changing hosts rechecks workspace membership. SCIM uses its separate provisioning credential and tenant selection. Keep the canonical URL for signed links.

Without an explicit resolver, generated apps keep the production/staging default of mapping the `APP_URL` hostname to starter tenant 1 with no trusted proxy. An explicit resolver handles host selection in every environment. It includes the `APP_URL` hostname only if the application's lookup approves it. Keep `APP_URL` set to the app's canonical public URL for signed links and redirects. `CSRF_TARGET_ORIGIN` remains a separate single-origin setting. Approving a tenant hostname does not add it to the CSRF origin policy.

`FEATURE_PUBLIC_READS` does not enable guest `x-tenant-id` selection. Development tests that select guest tenants opt in with `TENANT_DEV_HEADERS=true`, which production and staging reject. A tenancy-enabled production login or storefront needs the public host binding. The secrets guard allows public reads; they do not bypass the host resolver or authentication on other routes. The framework creates no domain table or migration, rewrites no data and approves no wildcard hosts.

### Shared tenant lookups across adapters

Set `defineApp({ resolveTenant })` to customize the trusted tenant lookup used by the built-in HTTP auth adapters, SCIM, jobs and durable outbox delivery in RLS apps. Use the supplied database session and tenant ID. A missing tenant or an identity mismatch denies the operation. A custom HTTP metadata adapter supplies its own tenant lookup. Authentication and membership checks continue to use the restricted runtime connection.

Core tenant and account lookups use typed queries with bound identifiers. Under RLS, keep tenant-specific work on the database session supplied to the request or job.

### Development identities without account tables

`GuestGuard` marks an enabled local header identity with the trusted `guest` credential source. Tenant middleware applies the same approved-host/development-tenant-header policy used for an account-free principal; it does not query `users` for that identity. `TENANT_DEV_HEADERS=true` is still required for local anonymous/development `x-tenant-id` selection. Otherwise local requests use the default tenant or an approved host. In production/staging, missing or unknown host mappings fail closed; a development identity's role does not grant a tenant-header override. The ordinary `GuestGuard` production refusal remains in effect.

Session, bearer and Basic identities resolve membership through the account directory. An unavailable membership database is an error. Never fall back to the default tenant.

For tenant-owned resources, set ownership from the request’s tenant context and define a policy for each permitted action. Use [the RLS module generator](BUILDING-APPS.md) to create the table policies and model together.

When registering `GuestGuard` under a named or default guard, preserve its `guest` credential source so that account-free development requests use the right lookup path. See [authentication](AUTH.md) for CSRF behavior.

### Files and identifiers

An RLS application's storage manager scopes each operation to the current
workspace. Store the logical path returned by `put` or `writeStream`, such
as `products/image.png`. The driver sees `workspaces/<id>/products/image.png`.
The same partition applies to reads, deletions and temporary URL generation.
A workspace must be active even for a background job. Check authorization
before issuing a temporary URL. Its holder can use it until it expires.
An independently constructed storage driver has no application context.

PostgreSQL sequences can span workspaces. Numeric IDs can have gaps and
can indicate overall activity. They do not prove ownership or permission.
Use a separate opaque public identifier when count disclosure matters.
