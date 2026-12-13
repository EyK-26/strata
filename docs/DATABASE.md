# Databases

Use model classes for ordinary application data and select them from the current
execution's database session. Migrations create the schema. Custom repositories,
compiled SQL and native adapters remain available for specialized data access.

## The engine

Strata supports PostgreSQL only, through Bun's native `SQL` client (application
driver `pgsql`). Development Compose files and generated apps pin the
`postgres:19.0` image used in CI. RLS tenancy, `ILIKE`, full-text `tsMatch`, `RETURNING` and
row locks are available everywhere.

A generated application's definition captures connection configuration from the
environment; framework bindings receive explicit configuration rather than reading
`.env`. Choose one primary database for a feature. Named connections can support
separate stores, but a transaction cannot atomically commit across them.

Connections use `{ driver: "pgsql", url }` with a `postgres://` or `postgresql://`
URL. A connection also accepts a positive `max` pool size and `idleTimeout`, `maxLifetime` and `connectionTimeout`
in seconds. See [session configuration](DATABASE-SESSIONS.md).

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
`field.nullable(field.string())` permits nulls. Boolean fields retain the native
`boolean | number` representation, and timestamps/dates retain `Date | string`.
JSON fields apply JSON casts. Add explicit casts or domain conversion when needed.
These declarations neither create columns nor validate HTTP input.

`$fillable` and `$guarded` govern mass assignment. Declare only intended writable
fields; derive ownership/tenant values from trusted context. Enable `$timestamps`
only when its timestamp columns exist and framework-managed timestamps are wanted.
The example relies on a database default for `created_at`. Generated IDs, nullable
columns and defaults may be omitted from writes, but database constraints still
apply. Use a request validator before writing untrusted data.

## Select models from the current session

Inside a controller, command invocation or other owned execution:

```ts
const notes = database.model(Note);
const note = await notes.create({ body: 'First note', category_id: categoryId });
const found = await notes.findOrFail(note.id);
await found.update({ body: 'Edited note' });
const label = found.preview();
await found.delete();
```

`find(id)` returns a model or `null`; `findOrFail(id)` rejects if missing. Hydrated
models retain subclass methods and their selected database/transaction binding.
Use `get("body")` for attributes, `fill(values)` plus `save()` for deferred edits,
and `update(values)` for an immediate write.

A model class is a declaration, not a global database handle. Use
`database.model(Note).query()`, not an unbound `Note.query()`. Do not retain a
session, bound facade, query, model or persistence-backed factory after its
execution ends. Expired capabilities reject instead of selecting another pool.
Application-lifetime services receive the current session as an argument.
See [application ownership](APPLICATION-OWNERSHIP.md).

`toObject()` returns attributes for internal use. `toArray()`/`toJSON()` apply
serialization visibility such as `$hidden` and `$visible`, appended accessors and
loaded relationships. Avoid returning `toObject()` for records containing secrets.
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
const notes = database.model(Note);
const page = await notes
	.query()
	.where({ category_id: categoryId })
	.orderBy({ id: 'desc' })
	.paginate({ page: 1, perPage: 20 });

const summaries = await notes
	.query()
	.where({ body: { ne: '' } })
	.select('id', 'body')
	.get(); // Array<Pick<NoteRecord, "id" | "body">>
```

Without `select`, queries return models. Projections return plain selected records
with hydration casts, without model methods or retrieved observers. `$hidden`
does not remove explicitly selected columns: projection is SQL selection, not
serialization. Column names and ordinary scalar inputs are checked by TypeScript;
runtime validation and database constraints remain necessary.

Filters include `eq`, `ne`, `in`, `notIn`, comparisons and `isNull`. PostgreSQL
supports `ilike` and `tsMatch`; other engines use their `LIKE` behavior for `ilike`
and reject `tsMatch`. Order items accept `nulls: "first" | "last"`.

`paginate` uses a count and an offset page. `cursorPaginate` walks the primary
key. `keysetPaginate` supports compound orderings ending in the unique primary key,
with non-null scalar ordering fields and a bounded page size. Pass its returned
cursor unchanged; do not reconstruct precise timestamps from JavaScript `Date`.
Cursors are not authorization tokens: reapply the same authorized filters on every
request. Pages are continuations, not snapshots. Use stable ordering and indexes.

For background batches use `chunkById`, especially when processing changes the
rows being read. For advanced predicates, projections and cursor limits, consult
[model query types](../src/core/database/modelQuery.ts) and
[pagination types](../src/core/pagination/index.ts).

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

Use eager loading (`with`) for lists to avoid a query per row. `withCount` adds
relation counts without loading the related rows. Other builders include
`hasMany`, `hasOne`, `belongsToMany`, through and polymorphic relationships;
[model methods](../src/core/database/model.ts) specify their keys and pivot options.
Class-reference relationships preserve the related subclass. Heterogeneous
`morphTo` maps retain less specific typing. Eager child queries do not inherit a
parent row lock. Relationships do not replace ownership checks or database RLS.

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

PostgreSQL supports RLS tenancy with a restricted runtime role, and application
column tenancy without RLS. Tenant-owned reads and writes must retain the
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

Run `bun run db:migrate`; use `bun strata migrate:status` to inspect supplied
migration history. Files live in `src/db/migrations`, tracked in
`framework_migrations`. Seed separately. Preserve applied filenames and definitions;
add a new migration for later changes. `migrate:fresh` is a destructive development
reset, not a production upgrade. Restore missing historical files before rollback.

`defineMigration` executes the accumulated schema plan after its callback resolves.
Raw `db.unsafe(...)` calls run immediately: use a later migration or explicit
`Schema.run` before data changes that depend on newly created tables. The helper
does not make DDL transactional.

Schema details worth deciding before migration:

- `uuid("id").primary()` uses the PostgreSQL UUID type;
  it does not generate UUIDs. Supply validated strings, for example `crypto.randomUUID()`.
- `bigId()` generates 64-bit identities; `bigInteger()` is not automatically generated.
  Match foreign-key widths and handle values above JavaScript's safe-integer range.
- Unsupported alterations reject rather than disappear.
- `schema.drop` uses PostgreSQL CASCADE. Use explicit restrictive SQL when dependent
  data must prevent a rollback.

For supported constraints and explicit engine selection, see the
[schema API](../src/core/database/schema/schema.ts) and
[blueprint methods](../src/core/database/schema/blueprint.ts).

## Custom data access and engine limits

A selected model's `repository()` supplies lower-level access. `query().project`,
aggregates and `sumBy` return plain rows; grouped sum totals remain database text
or null to avoid assuming JavaScript number precision. Conditional repository
`update`/`delete` return affected-row counts. They require explicit predicates and
do not apply model fillable rules, casts, timestamps or per-row observers. Apply
model predicate scopes explicitly when using a raw repository query. Do not send
plaintext secrets into bulk writes expecting instance write hooks.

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

Advanced construction is documented by the public [definitions](../src/core/database/definitions.ts),
[repository query](../src/core/database/repositoryQuery.ts) and
[connection contracts](../src/core/database/driverPorts.ts). Existing `createModel`
definitions and custom repositories remain supported without changing ordinary
class-model authoring. Explicit native clients own their connection cleanup.

## Factories

`bun strata make:factory Note` writes a factory helper for an existing model.
Its definition supplies a complete `NoteRecord`; `make()` performs no database work.
For `create()`, provide persistence from the current execution, such as
`async values => (await database.model(Note).create(values)).toObject()`.
Await creation before leaving that scope. Parent/child factory work is atomic only
when explicitly bound to the same transaction. See the
[factory API](../src/core/database/factory.ts) for states, sequences and associations.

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
        primary: { driver: 'pgsql' as const, url: primaryUrl, max: 5 },
        read: { driver: 'pgsql' as const, url: replicaUrl, max: 5 },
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
