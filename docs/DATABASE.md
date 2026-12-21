# Databases

Use model classes for ordinary application data and select them from the current
execution's database session. Migrations create the schema. Custom repositories,
compiled SQL and native adapters remain available for specialized data access.

The PostgreSQL runtime role is trusted application code. The role applies
transaction-local workspace and identifier settings to enter its authorized
RLS scope. Keep raw SQL text under application control, bind all data as
parameters, and use the selected transaction from the request or invocation.
Record bindings return 404 for both a missing record and a record denied by
its policy. Use `conceal: false` on `kernel.bindModel`, `securedBindRouteModel`
or `securedBindRouteModelByKey` only when callers may learn that the record
exists. This choice applies to record policy decisions. Authentication, route
permissions and list visibility have their own rules.

## The engine

Strata requires PostgreSQL 19 or newer and talks to it through Bun's native `SQL`
client. PostgreSQL 19 is a minimum, not an upper bound:
every later 19.x release and every later major (PostgreSQL 20 and on) is accepted.
Development Compose files and generated apps use the `postgres:19.0` image that CI
qualifies, the oldest supported release; a Compose image tag names one release, so raise
it deliberately. Startup readiness and every administrative database command
(provisioning, migrations, grants) read `server_version_num` first and refuse a major
older than 19, or a server that does not report a readable version, before running
anything else. RLS tenancy, `ILIKE`, full-text `tsMatch`, `RETURNING` and
row locks are available everywhere.

A generated application's definition captures connection configuration from the
environment; framework bindings receive explicit configuration rather than reading
`.env`. Choose one primary database for a feature. Named connections can support
separate stores, but a transaction cannot atomically commit across them.

PostgreSQL is the only engine, so a connection names no driver: it is `{ url }` with a
`postgres://` or `postgresql://` URL, and any other key is refused. A connection also accepts a positive `max` pool size and `idleTimeout`, `maxLifetime` and `connectionTimeout`
in seconds. See [session configuration](DATABASE-SESSIONS.md).

Use explicit database paths and separate migration, runtime and operations logins.
Administrative commands check the live database before schema changes. Provisioning
uses a maintenance database to create the target. An inherited `PGDATABASE` cannot
redirect an explicitly named database. Runtime roles must not own protected tables,
including through role membership.

Use transaction-local policy scopes for tenant and identity access. Each scope
sets the selected value and clears the other in one statement. Avoid session-level
`SET` on pooled connections. It persists across transactions and unscoped SQL.
Generated RLS migrations index tenant and credential predicates. A user-owned
policy builds an array of matching user IDs per statement. Check query plans and
memory use with your largest tenant before deploying.

## Declare a model

```ts
import { defineModel, field, type ModelAttributes } from '@getstrata/core/database/model';

export class Category extends defineModel({
	table: 'categories',
	fields: { id: field.number(), name: field.string() },
}) {
	static $fillable = ['name'] as const;
	static $timestamps = false;
}

export class Note extends defineModel({
	table: 'notes',
	fields: {
		id: field.number(),
		body: field.string(),
		category_id: field.number(),
		created_at: field.timestamp(),
	},
	defaultOrderBy: { column: 'id', direction: 'ASC' },
}) {
	static $fillable = ['body', 'category_id'] as const;
	static $timestamps = false;

	preview() {
		return this.get('body').slice(0, 80);
	}
	category() {
		return this.belongsTo(Category, 'category_id');
	}
}

export type NoteRecord = ModelAttributes<Note>;
```

Add both classes to the generated `src/models/register.ts` model list, keeping
existing entries. In lower-level application composition, pass `models: [Note,
Category]` to `createDatabaseBindings`. Registration derives default repositories
and snapshots metadata before the application serves work. No separate table,
record interface, repository export or construction callback is required.

The primary key defaults to `id`; set `primaryKey` for another declared field.
`field.string()`, `number()`, `binary()` and `json<T>()` describe attributes;
`field.nullable(field.string())` permits nulls. Boolean fields are `boolean`,
as PostgreSQL returns them, and timestamps/dates retain `Date | string`.
JSON fields apply JSON casts. Add explicit casts or domain conversion when needed.
These declarations neither create columns nor validate HTTP input.

`$fillable` and `$guarded` govern mass assignment. Declare only intended writable
fields; derive ownership/tenant values from trusted context. Enable `$timestamps`
only when its timestamp columns exist and framework-managed timestamps are wanted.
The example relies on a database default for `created_at`. Generated IDs, nullable
columns and defaults may be omitted from writes, but database constraints still
apply. Use a request validator before writing untrusted data.

## Select models from the current session

In a business controller, query the registered model directly. The request
selects its session. Under RLS, this happens inside the tenant transaction.

```ts
const note = await Note.create({ body: 'First note', category_id: categoryId });
const found = await Note.findOrFail(note.id);
await found.update({ body: 'Edited note' });
const label = found.preview();
await found.delete();
```

`find(id)` returns a model or `null`; `findOrFail(id)` rejects if missing. Hydrated
models retain subclass methods and their selected database/transaction binding.
Use `get("body")` for attributes, `fill(values)` plus `save()` for deferred edits,
and `update(values)` for an immediate write.

Use `Note.query()` for a fresh builder. Outside a business handler or tenant
policy callback, select the session explicitly with `database.model(Note)`
or use `DB.run(database, work)` from `@getstrata/core/database/model`. A static
call without a scope throws. [Model scopes](ORM-REFERENCE.md#models-and-writes)
also explain how transactions and savepoints affect new queries.

Do not retain a
session, bound facade, query, model or persistence-backed factory after its
execution ends. Expired capabilities reject instead of selecting another pool.
Application-lifetime services receive the current session as an argument.
See [application ownership](APPLICATION-OWNERSHIP.md).

`toObject()` returns attributes for internal use. `toArray()`/`toJSON()` apply
serialization visibility such as `$hidden` and `$visible`, appended accessors and
loaded relationships. A nonempty `$visible` list allows only the named keys. `$hidden`
takes precedence over this list. `makeVisible(...keys)` reveals those keys on the current
instance while retaining its other visible keys. `makeHidden(...keys)` hides those keys.
When both methods affect a key, the last call wins. `append(...keys)` selects accessors for
serialization and follows the same visibility rules as stored fields and loaded relationships.
Each nested model applies its own rules. A resource presenter can select public fields directly
from typed attributes and loaded relationships. Avoid returning `toObject()` for records containing secrets.
Casts and asynchronous dehydration run on instance writes. Model observers run immediately
inside the current operation or transaction; an observer can therefore run for a write that
later rolls back. They are not commit notifications.

Instance `forceDelete()` runs `forceDeleting` before the repository write and `forceDeleted`
after a row is deleted. Instance `restore()` runs `restoring` before its write and `restored`
after accepting the restored attributes. Returning `false` from either before hook cancels
the write (`false` for force delete, `null` for restore). After hooks run only when a row was
affected. Ordinary `delete()` keeps its `deleting`/`deleted` hooks; these operations do not
also emit save/update hooks. Repository and bulk-query writes do not run per-model observers.

For commit-aware effects, declare `defineModelListener(Model, 'restored', handler)` or
`defineModelListener(Model, 'force-deleted', handler)` from
`@getstrata/bootstrap/discoverListeners`, and include the returned declarations in application
discovery. These listeners run after commit and are discarded on rollback. A force-deleted
listener receives only the deleted primary key as `{ id }`. Transactional repository listeners
remain inside the explicit transaction, before the model's after observer.

## Query and project

```ts
import { op } from '@getstrata/core/database/model';

const notes = database.model(Note);
const page = await notes
	.query()
	.where({ category_id: categoryId })
	.orderBy({ id: 'desc' })
	.paginate({ page: 1, perPage: 20 });

const summaries = await notes
	.query()
	.where({ body: op({ ne: '' }) })
	.select('id', 'body')
	.get(); // Array<Pick<NoteRecord, "id" | "body">>
```

Without `select`, queries return models. Projections return plain selected records
with hydration casts, without model methods or retrieved observers. `$hidden`
does not remove explicitly selected columns: projection is SQL selection, not
serialization. Column names and ordinary scalar inputs are checked by TypeScript;
runtime validation and database constraints remain necessary.

Use `op` for `eq`, `ne`, `in`, `notIn`, comparison, `isNull`, `ilike` and `tsMatch` filters.
Order items accept `nulls: "first" | "last"`.

Undefined predicate values raise `QueryInputError`, including undefined operator
operands and sparse/undefined array entries. Omit an optional filter deliberately
or use null explicitly; reject missing ownership identifiers rather than broadening
the query. See [filter rules](ORM-REFERENCE.md#query-builder).

`paginate` uses a count and an offset page. The bound model facade’s
`cursorPaginate` walks the primary key. `keysetPaginate` supports compound
orderings ending in the unique primary key,
with non-null scalar ordering fields and a bounded page size. Pass its returned
cursor unchanged; do not reconstruct precise timestamps from JavaScript `Date`.
Cursors are not authorization tokens: reapply the same authorized filters on every
request. Pages are continuations, not snapshots. Use stable ordering and indexes.

For background batches use `query().chunkById(count, callback)`, especially when
processing changes the rows being read. It seeks by primary key, awaits each batch,
and stops when the callback returns false; it is not one snapshot/transaction.
Do not change primary keys while traversing. For advanced predicates, projections
and cursor limits, consult
[query and batch reference](ORM-REFERENCE.md#query-builder).

## Validate form input

A schema-based request infers its output from the same rules used by `validateObject`.

```ts
import { FormRequest } from '@getstrata/core/http/formRequest';
import { booleanRule, optional, required, stringRule } from '@getstrata/core/validation/rules';

class SaveNote extends FormRequest.rules({
	title: { label: 'Title', rules: [required(), stringRule()] },
	pinned: [booleanRule(), optional().default(false)],
}) {}

const values = await new SaveNote().validate(request);
```

Use `message(rule, text)` to customize a rule message. Validation reports the
first failed rule per field. For database-backed checks, override `databaseRules()`
and return `exists(value => query)` or `unique(value => query)` for the field.
Build the query from the current `DatabaseSession` so it uses the request's tenant
and transaction. Enforce uniqueness at the database as well to handle concurrent writes.

## Conditional model requests

A stable row-only GET can opt in to a strong model `ETag` with `etag: true`.
Send the tag in `If-Match` on PATCH, PUT or DELETE. The framework locks and
rechecks the loaded row in the owning transaction before running the action.
A stale tag returns 412. A conditional GET or HEAD with a matching
`If-None-Match` returns 304. [Conditional requests](NATIVE-HTTP.md#conditional-requests).

## Soft deletes and scopes

Declare `softDeletes: true` and a nullable `deleted_at` field/column, or choose
`softDeletes: { column: "archived_at" }`. Reads hide deleted rows by default;
`withTrashed()` includes them and `onlyTrashed()` selects them. Instance `delete()`
marks the deletion column, `restore()` clears it, and `forceDelete()` permanently
removes the row. Bulk deletes follow the table’s soft-delete policy without
per-instance observers.

Class models use reusable query functions for local scopes; Laravel-style
`scopeX` methods are ignored and static `$scopes` is rejected at registration. Explicit lower-level
model definitions accept `scopes` callbacks. Those global predicates form protected
AND groups, including relation queries. Direct repository access bypasses model
scopes, and a scoped read does not authorize a later by-id write. See the
[scope and batching reference](ORM-REFERENCE.md#batches-and-scopes).

## Relationships

Register every related model. Relationship methods accept a class or a lazy class
reference such as `() => Category` when imports are circular:

```ts
const note = await database.model(Note).findOrFail(noteId);
const category = await note.category().get(); // Category | null
const sameCategory = await database
	.model(Note)
	.query()
	.where({ category_id: categoryId })
	.with('category')
	.get();
```

Relationship `where()` accepts a plain predicate object, including inside
`whereHas` callbacks. Pass `relation.where({ id: op({ in: ids }) })` with an array
for either `in` or `notIn`. A callback or malformed membership operand throws
when you compose the filter. Omit absent filter keys and use `null` for a null
comparison. The relation copies the predicate when you add it, so later
changes to `ids` leave the query unchanged.

Use eager loading (`with`) for lists to avoid a query per row. `withCount` adds
relation counts without loading the related rows. Other builders include
`hasMany`, `hasOne`, `belongsToMany`, through and polymorphic relationships;
[relationship reference](ORM-REFERENCE.md#relationship-methods) specifies their keys and pivot options.
Class-reference relationships preserve the related subclass. `note.loaded('category')`
reads the eager-loaded model without querying. It returns `undefined` when there is
no loaded model, including an eager lookup without a matching row. Use
`ModelQueryResult<Note, 'comments_count'>` to name
an eager count result in a function signature. Heterogeneous
`morphTo` maps retain less specific typing. Eager loads take the relation and
parent key from a single snapshot when the query runs. Eager child queries do
not inherit a parent row lock. Relationships do not replace ownership checks
or database RLS.

## Transactions and tenancy

```ts
await database.transaction(async (tx) => {
	const note = await tx.model(Note).findOrFail(noteId);
	await note.update({ body: 'Published' });
	// Select every other participating model/repository from tx too.
});
```

Throw to roll back. Returning a 4xx `Response` is still a successful callback, so
map business errors outside the transaction. `tx.requestRollback()` explicitly
requests rollback while preserving the callback result. Nested transactions use
savepoints on the same connection; await siblings sequentially. Do not use the
parent session while its child transaction is active or leak transaction models
outside the callback. Post-commit listener failure does not undo committed rows.

Use `tx.afterCommit` for work that must run only after commit; durable external
work belongs in an outbox written in the same transaction. SQL transactions cannot
atomically commit an email, object upload or another database connection.
For cancellation, checkout metrics, cleanup and outcome rules, see
[database sessions](DATABASE-SESSIONS.md).

PostgreSQL supports RLS tenancy with a restricted runtime role. Tenant-owned reads
and writes must retain the
selected policy and authorized tenant predicates; a `tenant_id` column alone does
not isolate rows. Cross-owner or cross-tenant nesting rejects. Runtime credentials
must not provision roles or perform migrations. See [tenancy](TENANCY.md).

## Application migrations

Generate a file with `bun strata make:migration create_categories`, then keep its
generated name and fill in its schema callbacks:

```ts
import { defineMigration } from '@getstrata/core/database/migrations';

export default defineMigration({
	name: '0010_categories',
	up(schema) {
		schema.create('categories', (table) => {
			table.id();
			table.string('name', 120);
		});
	},
	down(schema) {
		schema.drop('categories');
	},
});
```

Run `bun run db:migrate` to apply the files in `src/db/migrations`. A migration's
exported name must match its filename without the extension. The
`framework_migrations` history stores the checksum of each discovered file.
Preserve applied files and add a migration for later changes.

Use `bun strata migrate:status` to inspect applied, pending, changed or missing
entries. With `--json` it emits JSON. Add `--check` to fail when the inventory
is incomplete. Use `bun strata migrate --pretend` on an existing history to list
pending work. Preview and apply both refuse changed applied definitions before
running any pending migrations. Restore the original file and add a migration
for the change.

`defineApp` discovers `src/db/migrations` when `migrations` is omitted or set to
`{}`. Applications without file migrations can omit that directory. Set
`migrations.directory` relative to the application root to use a different,
required directory. Migration commands load the current inventory for each
operation. Status and preview inspect an existing history with a login that can
read it.

HTTP startup captures the file inventory for `/ready` and `/health`. Pending
files and checksum mismatches return HTTP 503. Probes read history with the
runtime role. Startup applies migrations when explicitly requested with
`migrate: true`. An HTTP boot that applies file migrations uses the same inventory
for execution and readiness. Command and worker startup loads the files when
asked to apply them. Route inspection skips migration
inventory and database probes. An application-owned `migrate` callback replaces
the apply step. File-based status, rollback, fresh and HTTP readiness continue to
use the configured directory. For a schema managed entirely by the application,
use the application's `health` callback to check its requirements.

`migrate:fresh` replaces the `public` schema and reapplies the current migration
files. It works after a branch change and does not execute down methods. Run it
only on a disposable development or test database, with the application and
workers stopped. PostgreSQL removes objects dependent on the dropped schema.

A failed migration prints its name, direction and, for a PostgreSQL error, the SQLSTATE
and server message: `Migration 0007_tags failed during up. PostgreSQL 42701: column "..."
specified more than once`. The SQL text, parameters and row detail are left out. Add
`--verbose` (`bun strata migrate --verbose`) to print the full error with its cause chain
and stack.

`defineMigration` executes the accumulated schema plan after its callback resolves.
Raw `db.unsafe(...)` calls run immediately: use a later migration or explicit
`Schema.run` before data changes that depend on newly created tables. The migration
runner uses an advisory lock when it checks migration history and defaults to a
transaction for each migration. A failed transactional migration rolls back its
schema and history changes. Previous successful migrations stay applied.
`migrate:status` also reports applied migrations whose source files are missing. Use
`transactional: false` for operations that PostgreSQL requires outside transactions.
The setting applies to rollback too.

`migrate:rollback` undoes the latest batch by default. Use `--step <count>` to
select the most recently applied migrations, across batch boundaries when
needed. Each down runs in reverse application order, including for files added
between previously applied filenames. New history rows carry an explicit
application sequence. The first writing migration command upgrades older
history in batch and filename order, the ordering recorded by the old runner.
Within legacy batches the exact application order is unavailable. Restore
missing or changed migration files before rolling them back. Consecutive
transactional downs share a transaction, so a failed rollback guard leaves that
segment applied. A nontransactional migration runs on its own.

A fresh reset whose inventory is fully transactional either replaces and reapplies
the full schema, or preserves the original state when a migration fails. A
nontransactional migration requires PostgreSQL to commit the reset before
reapplication. If one fails, inspect the reported migration and use the normal
migration command to resume pending work after correcting the cause.

Schema details worth deciding before migration:

- `uuid("id").primary()` uses the PostgreSQL UUID type;
  it does not generate UUIDs. Supply validated strings, for example `crypto.randomUUID()`.
- `bigId()` generates 64-bit identities; `bigInteger()` is not automatically generated.
  Match foreign-key widths and handle values above JavaScript's safe-integer range:
  pass them as bigints or strings, because filters and writes reject a number
  beyond `Number.MAX_SAFE_INTEGER` (see [exact numbers](ORM-REFERENCE.md#query-builder)).
- Unsupported alterations reject rather than disappear.
- `schema.drop` uses PostgreSQL CASCADE. Use `schema.dropIfEmpty(table, context)` in a
  `down(schema, db, context)` when existing rows must prevent a rollback: it locks the
  table, checks for rows with row security off (rows a policy hides still count, and a
  role that row security applies to fails instead of seeing none) and refuses with
  `Cannot roll back <table> while it contains data.`. `make:model -m` and
  `make:module` generate this rollback.
- `schema.enableTenantRls(table)` enables and forces the tenant isolation policy
  (`tenant_id = app_current_tenant_id()`) of a tenancy application on a table with a
  `tenant_id` column, in the same migration that creates it.
- Index names longer than PostgreSQL's 63-byte limit, default or explicit, keep a
  prefix and receive a stable hash suffix. `dropIndex(name)` resolves a long name
  the same way. A database migrated before this holds the name PostgreSQL truncated:
  `dropIndex` drops that index when its columns and kind produce the requested
  default name, leaves it alone when it belongs to a different default name with the
  same first 63 bytes, and otherwise fails instead of guessing (an explicit name or an
  expression index such as full text). Drop such an index by its stored name.
  If a migration already ran with a long default name, inspect `pg_indexes`
  and add a forward migration to create any missing index or rename a truncated one.
- `foreignId(name)` uses `BIGINT` for references to `bigId` keys. Use
  `foreignId(name, 'integer')` for a 32-bit `id` key when the column should
  remain `INTEGER`. PostgreSQL's native driver returns `BIGINT` values as text.
- Foreign keys, views that run with their owner's rights and `SECURITY DEFINER`
  functions bypass row-level security. In an RLS app, reference tenant-owned tables
  with `constrainedToTenant()` (a composite `(tenant_id, parent_id)` key), create
  views `WITH (security_invoker = true)` and keep `SECURITY DEFINER` functions away
  from tenant tables. See [what RLS does not cover](TENANCY.md#what-row-level-security-does-not-cover).

For supported constraints and explicit engine selection, see the
[schema reference](ORM-REFERENCE.md#schema-and-migrations).

## Custom data access and engine limits

A selected model's `repository()` supplies lower-level access. `query().project`,
aggregates and `sumBy` return plain rows; grouped sum totals remain database text
or null to avoid assuming JavaScript number precision. Conditional repository
`update`/`delete` return affected-row counts. They require explicit predicates and
do not apply model fillable rules, casts, timestamps or per-row observers. Apply
model predicate scopes explicitly when using a raw repository query. Do not send
plaintext secrets into bulk writes expecting instance write hooks. A custom
repository’s `hooks.transformWrite` also applies to bulk writes.

For `repository.upsert(values, conflictColumns, updateColumns?)`, omitting
`updateColumns` updates all supplied non-conflict columns after transformation.
An empty list keeps the existing row on conflict. Strata checks column names
against the table declaration and requires each update column to have a defined
insert value after transformation. A nonempty update list must include every
non-conflict column that `transformWrite` adds or changes, unless the caller
explicitly declares a supplied, independent column in the fourth argument.
For example, `repository.upsert(values, ['id'], ['name'], { insertOnlyColumns: ['email'] })`
allows a hook to normalize the supplied email for insertion while updating only
the name on conflict. Declare a column insert-only only if its stored value can
remain valid when any listed update column changes. Strata does not check this:
it sees what the hook returns, not which inputs it read.

Every insert-only column must be supplied by the caller. A column that only the hook
adds cannot be declared insert-only, because Strata cannot tell a digest of the
insert-only `email` from a value derived from the updated `name`, which would go
stale on conflict. To keep a hook-derived companion of an insert-only column, compute
it before the call, supply it and declare both:
`repository.upsert({ ...values, email_digest }, ['id'], ['name'], { insertOnlyColumns: ['email', 'email_digest'] })`.
The hook may still rewrite both on insert.

For example, if the hook derives `email_digest` from `email`, leave the digest
out of the input and pass `['email', 'email_digest']` as the update list. Strata
compares the input and transformed values, so it cannot infer a dependency if
you supply a digest that already equals the hook output. Explicitly include
both columns to keep them in sync on conflict.

Inside an owned transaction, `lockForUpdate`/`sharedLock` support PostgreSQL row
locks with wait/nowait/skip-locked options and locking selected tables with `of`.
Keep lock order consistent.

Raw `execute({ text, params })` uses PostgreSQL placeholders (`$1`, `$2`, ...).
Bind values instead of interpolating request data.
Identifiers must be trusted declared names. Select a named connection with
`database.connection("reporting")` before opening a transaction; unknown names and
cross-pool transaction switches reject.

Use UTC timestamps consistently; `timestamptz` columns store instants and read back
as `Date`. Use explicit domain conversion and JSON encoding.

Use the public `@getstrata/core/database/definitions`,
`@getstrata/core/database/repositoryQuery` and `@getstrata/core/database/connection`
imports for advanced construction; consult their installed TypeScript declarations
and the [public API catalog](API-REFERENCE.md). Existing `createModel`
definitions and custom repositories remain supported without changing ordinary
class-model authoring. Explicit native clients own their connection cleanup.

## Factories

`bun strata make:factory Note` writes a factory helper for an existing model.
Its definition supplies a complete `NoteRecord`; `make()` performs no database work.
For `create()`, provide persistence from the current execution, such as
`async values => (await database.model(Note).create(values)).toObject()`.
Await creation before leaving that scope. Parent/child factory work is atomic only
when explicitly bound to the same transaction. See the
[factory reference](ORM-REFERENCE.md#factories) for states, sequences and associations.

## PostgreSQL aggregates

Counts, pagination totals and `withCount` results are numbers. Strata rejects
counts outside the safe integer range. Sums and averages can return strings
when PostgreSQL returns decimal text or integers beyond that range. Pass those
strings directly to your decimal library for exact calculations. Minimum and
maximum values can also be text or dates. Grouped sums retain decimal text or
`null`.

## Full-text search

Create a GIN index in a migration, then use the same columns in the same order
and the same search configuration when querying.

```ts
table.fullText(['title', 'body'], { name: 'articles_search', config: 'english' });
```

```ts
const matches = await articles
	.query()
	.whereFullText(['title', 'body'], search, { config: 'english' })
	.get();
```

The default configuration is `english`. Use `simple` for text where stemming
is unwanted. An index with `concurrently: true` requires a migration with
`transactional: false`. Use `tsMatch` and `tsRank` for an existing `tsvector`
column.

## PostgreSQL poolers and read replicas

The native adapter preserves PostgreSQL URL query parameters while pinning the database
named in the URL path. Transport and supported native-client settings can therefore be
supplied in the owning application's URL. Use your provider's Bun-compatible TLS settings
and validate them against that deployment.

For PgBouncer transaction pooling without compatible prepared-statement tracking,
disable named prepared statements with prepare=false:

    DATABASE_URL=postgres://strata_app:password@pgbouncer:6432/strata?prepare=false

Append &prepare=false when the URL already has query parameters. Prepared-statement
support depends on the PgBouncer version and configuration; verify it through the actual
pooler before enabling it. Disabling preparation trades statement caching for compatibility.
The native PostgreSQL regression checks this URL setting on a reserved connection; it does
not provision or certify an external PgBouncer deployment.

A reserved frontend connection is not a permanent PostgreSQL backend under transaction
pooling. Keep tenant context and temporary statement/lock deadlines transaction-local
(SET LOCAL) inside the owned transaction. Session-level advisory locks, LISTEN,
session-dependent temporary tables and other state spanning transactions need a compatible
pooling mode or a direct connection. Role defaults must apply to the backend identity the
pooler actually uses. Refresh existing backend sessions after changing those defaults.

Framework pool gauges describe the application's frontend reservations and waiters, not
PgBouncer backend utilization or PostgreSQL's max_connections. Observe the pooler's
administrative statistics separately. See [pool admission and observations](DATABASE-SESSIONS.md)
for connection limits, deadlines, ownership and metric definitions.

Named connections provide explicit read-replica selection:

    const connections = {
        primary: { url: primaryUrl, max: 5 },
        read: { url: replicaUrl, max: 5 },
    };

    // Declare both in createDatabaseBindings, with default: 'primary'.
    const rows = await db.connection('read').execute({
        text: 'SELECT id, title FROM notes WHERE category_id = $1',
        params: [categoryId],
    });

Strata does not automatically route reads, promote replicas or provide cross-pool atomic
transactions. Select the connection before opening a transaction; that transaction stays
on its one pool. Use the primary for writes, authorization state requiring current data,
and read-after-write consistency unless the application explicitly tolerates replication
lag. Configure replica roles and server read-only enforcement; naming a connection read
does not itself prevent writes. Each named connection has its own pool and observations,
and each counts toward the deployment's connection budget.
