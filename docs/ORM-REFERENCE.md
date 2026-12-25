# ORM API reference

Import model APIs from `@getstrata/core/database/model`, schema APIs from
`@getstrata/core/database/schema`, and factories from
`@getstrata/core/database/factory`. Use the [database guide](DATABASE.md) for a
complete model/migration example and the [public API catalog](API-REFERENCE.md)
for other import paths. The installed declarations provide precise generic types.

## Models and writes

In a business HTTP handler, use a registered model class directly. For example,
`await Note.where({ body: 'draft' }).get()` returns instances of `Note`. The class
also exposes `query()`, `with()`, `find()`, `findOrFail()`, `create()`, `all()`
and `count()`. Each call starts from the session selected for this execution.

With PostgreSQL RLS, the framework selects the tenant transaction after applying
the workspace policy. Identifier callbacks and post-commit observers do not
inherit that selection. Outside a model scope, static calls throw. There is no
fallback connection.

For the automatic entry points, see [application ownership](APPLICATION-OWNERSHIP.md#persistence-tasks-and-cleanup).
For explicitly scoped work, use `DB.run(database, work)`
from `@getstrata/core/database/model` with an existing session. It does not
establish a tenant. For tenant work, use the established tenant policy callback.
Use `DB.transaction(async () => { ... })` inside a scope to select the transaction
or savepoint for new static queries. Finish queries inside the callback.

You can also select a registered class explicitly with `database.model(Note)`
or `tx.model(Note)`. Models and query builders stay bound to the session that
created them. The table below describes the full bound model and instance API.

| Operation                                                        | Contract                                                                                                                                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `newRecord(values)`                                              | Build an unsaved model; mass-assignment rules apply.                                                                                                                                 |
| `create(values, guarded?)`                                       | Save one model and return it. The optional second argument supplies trusted non-fillable values, such as a workspace ID.                                                             |
| `find(id)`, `findOrFail(id)`                                     | Return one model or null; the latter throws when absent.                                                                                                                             |
| `model.fill(values)`                                             | Apply mass assignment without writing.                                                                                                                                               |
| `model.set(column, value)`                                       | Explicit trusted assignment, including non-fillable fields; persists on save.                                                                                                        |
| `model.save()`, `model.update(values)`                           | Save pending attributes, or fill and save immediately.                                                                                                                               |
| `model.fresh()`                                                  | Resolve a new instance by persisted key under the same scopes. Local edits are untouched. Returns null for a new or missing record.                                                  |
| `model.isDirty(...columns)`                                      | Compare pending values with their persisted snapshots, including nested edits. New records have only pending values.                                                                 |
| `model.wasChanged(...columns)`                                   | Check the last accepted write on this instance. Insert records all returned columns. Update records the model write payload. Refresh clears this history and rollback restores it.   |
| `model.replicate(...except)`                                     | Make an unsaved copy of assignable public columns in the same session, excluding key, timestamps, `tenant_id`, soft-delete marker, hidden fields, hashed casts and named exceptions. |
| `model.touch()`                                                  | Write `updated_at` on a clean, persisted model with timestamps enabled. Applies scopes, update observers and write hooks. Save or discard pending edits first.                       |
| `model.loadMissing(...relations)`                                | Load only missing relations, including nested paths. Existing constrained and empty results stay cached.                                                                             |
| `model.refresh()`                                                | Reload the persisted row and discard pending edits/loaded relations.                                                                                                                 |
| `model.is(other)`                                                | Compare persisted identity within the same model definition, application, pool, tenant and key.                                                                                      |
| `model.increment(column, amount?)`                               | Atomic stored increment; ordinary single-model update observers apply.                                                                                                               |
| `insertMany(rows)`                                               | Atomic model batch; applies assignment/casts/timestamps without per-row observers/effects.                                                                                           |
| `firstOrCreate(where, values?)`, `updateOrCreate(where, values)` | Match before writing; database uniqueness constraints must enforce the intended identity.                                                                                            |

Use `Note.all()` to read the scoped collection and `Note.firstWhere(filter)` for a
single match. For ordering, bounds, locks or soft-delete visibility, start a
query instead, as in `Note.where({ body: 'draft' }).orderBy({ id: 'desc' }).first()`.
The shortcuts reject extra options.

`firstOrNew`, `firstOrCreate` and `updateOrCreate` require at least one column
with a scalar equality value in their first argument. An empty match is rejected
before it can select or update an arbitrary row. These attributes also seed a new
record. Pass structured write values in the second argument. Plain JSON such
as `{ gt: 1 }` is data. Query expressions such as `op({ gt: 1 })` are rejected
even inside nested model or table write values. Use `where()` for
comparisons, JSON predicates and other `op(...)` expressions, including explicit
`op({ eq: ... })`.

Declare `$fillable` or `$guarded` before using mass assignment. Explicit
`set` is a trusted application operation, not a way to accept arbitrary request
fields. Casts include `integer`, `boolean`, `date`, `datetime`, `json`,
`json-text` and `hashed`. PostgreSQL JSON/JSONB uses `json`: native scalar
strings remain strings. Use `json-text` only for JSON serialized into a TEXT
column. `json` delegates native parameter encoding to Bun SQL; `json-text` serializes
JSON into a string on writes. `hashed` hashes new plaintext with Bun's
password API and recognizes supported complete encoded hashes.

`model.data` and `toObject()` expose typed attribute snapshots for internal code.
`toArray()` and `toJSON()` apply visibility and accessors to the model and its loaded
relations recursively. A cyclic relationship graph raises a `TypeError`. Instance observers run during the
operation, before commit; use model listeners or `afterCommit` for commit-aware
effects. See [observer ordering](DATABASE.md#select-models-from-the-current-session).

`makeVisible('label')` reveals that attribute on the instance, including
when a class hides it or lists other visible fields. With no allowlist, the
other public fields stay public. `makeHidden('label')` hides it again.
The last choice for each field wins. Loaded relations and appended accessors
follow these rules too. A hidden append is skipped before its getter runs.
Use a resource with explicit fields for a stable public response.

After `with('category')`, read the eager value with `product.loaded('category')`.
For a dynamic relation declaration you can provide the expected type as
`product.loaded<Category>('category')`. `withCount('comments')` places the
count under `comments_count`. Supply a second argument to rename the attribute.

## Query builder

Use `when(value, apply, otherwise?)` to apply a synchronous constraint if a value
is truthy. Both callbacks receive the builder. The first also receives the value.
`orderByDesc('id')` replaces the order just like `orderBy({ id: 'desc' })`.

```ts
const products = await Product.query()
	.when(categoryId, (query, id) => query.where({ category_id: id }))
	.withWhereHas('reviews', (reviews) => reviews.where({ published: true }))
	.orderByDesc('id')
	.get();
```

`explain()` returns PostgreSQL's plan for the query as text. `explain({ analyze: true })` runs
the query to add actual timings, in a transaction it rolls back, and refuses a locking read.
It recognizes the locks the builder adds (`lockForUpdate`, `sharedLock`); a `FOR UPDATE` written
inside a raw `whereExists` fragment is not refused, and takes its locks until that rollback.

With `analyze`, PostgreSQL reports the work it did, not only what you may see. Under row-level
security, `Rows Removed by Filter` counts include other tenants' rows that the policy filtered
out. Treat a plan as operator output and do not show it to tenants.

```ts
console.log(await Product.query().where({ active: true }).explain({ analyze: true }));
```

In `bun strata tinker`, the same call works on any registered model.

`firstOr(() => fallback)` calls the fallback only on a miss. `sole()` reads up to
two rows from the selected window and requires exactly one. Zero matches raise
`RecordNotFoundError`; multiple matches raise `RangeError`.

`whereRelation('reviews', { published: true })` filters owners by a related record.
`withWhereHas` applies one constraint to both the existence check and eager load.
Additional `with('reviews.author')` paths share that constrained load in either
order. A second `withWhereHas` on the same relation is ambiguous and throws.
Use synchronous callbacks for `when` and relation predicates. Resolve async inputs
before building the query. Discard a builder after a rejected callback.
Self-relation predicates and aggregates
use a separate SQL alias to keep inner scopes and outer identifiers distinct.
Use a separate pivot or bridge table for many-to-many and through relations.
`whereBelongsTo(category, 'category')` requires a persisted related model in the
same session. These filters respect related model scopes and soft deletion.
On `hasOne`, use `latestOfMany(column?)` or `oldestOfMany(column?)`. The related
primary key serves as both the default sort and a deterministic tie breaker.

Obtain a builder with `Note.query()`. Add filters before a
terminal operation. Builders are mutable; use separate builders for separate
plans. Each terminal captures its inputs when called.

| Builder                                                               | Meaning                                                                                             |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `where({ column: value })`, `orWhere(...)`                            | Equality/predicate filters; object entries are ANDed.                                               |
| `where(builder => { ... })`                                           | Explicit grouped predicates with `where`/`orWhere`.                                                 |
| `whereNull(column)`, `whereNotNull(column)`                           | SQL null predicates.                                                                                |
| `whereIn(column, values)`, `whereNotIn(column, values)`               | Membership; an empty IN matches none, empty NOT IN adds no restriction.                             |
| `orderBy({ id: 'desc' })`                                             | Shorthand ordering.                                                                                 |
| `orderBy([{ column: 'id', direction: 'ASC', nulls: 'last' }])`        | Ordered items with explicit null placement.                                                         |
| `limit(n)`, `offset(n)`                                               | Bound the result; use cursor traversal for changing batches.                                        |
| `select('id', 'body')`                                                | Plain projected records with casts, not model instances; supports `get`, `first`, `keysetPaginate`. |
| `with('category', 'category.owner')`, `withCount('comments', alias?)` | Eager relations/counts.                                                                             |
| `has(name)`, `doesntHave(name)`, `whereHas(name, constrain?)`         | Relation existence; relation constraints remain scoped.                                             |
| `lockForUpdate({ wait: 'skipLocked', of: ['notes'] })`                | Row lock in an owned transaction. `sharedLock` uses a share lock.                                   |
| `whereDynamic(...)`, `whereExists(sql, params)`                       | Explicit advanced escape hatches; validate names and bind values.                                   |

Pass ordinary scalar values to `where({ column: value })` for equality. Build
other comparisons with `op` from `@getstrata/core/database/model`.

```ts
import { escapeLike, op } from '@getstrata/core/database/model';

const rows = await Note.query()
	.where({ id: op({ in: selectedIds }), priority: op({ gte: 1, lte: 5 }) })
	.where({ body: op({ ilike: `%${escapeLike(searchText)}%` }) })
	.get();
```

`op` accepts `eq`, `ne`, `in`, `notIn`, `gt`, `gte`, `lt`, `lte`, `isNull`,
`ilike`, and `tsMatch`. Its operators combine with AND. `ilike` accepts a SQL
pattern with `%` and `_` wildcards. `escapeLike` escapes both wildcards and the
escape character for literal user text.

A scalar `null` or `op({ eq: null })` means IS NULL. `op({ ne: null })` means
IS NOT NULL. `op({ in: [1, null] })` matches 1 or NULL. `op({ notIn: [1, null] })`
excludes both. An empty IN list matches zero rows. Conditional writes reject
empty NOT IN lists and require an explicit predicate.

Use `op({ json: value })` for JSONB equality and `op({ array: values })` for
PostgreSQL array equality. For a JSONB column, `op({ json: null })` matches a
stored JSON null. A PostgreSQL array operand takes scalar members in order,
including null elements. Direct object and array values in a filter throw
`QueryInputError`. `find` and `findOrFail` require scalar primary keys.

**Numbers must be exact.** A JavaScript number is sent as a 64-bit integer when it
is a safe integer and as a double otherwise. An integer beyond
`Number.MAX_SAFE_INTEGER` (2^53 - 1) is already rounded in JavaScript, and as a
double it equals every neighbouring `BIGINT`, so `where({ big: 2 ** 60 })` could
match, update or delete rows it does not name. Filters, row comparisons,
`whereExists` parameters, written values, increments and pivot keys therefore
reject such integers, `NaN` and `Infinity` with a `QueryInputError` before SQL
execution. Pass a bigint (`2n ** 60n`) or a decimal string (`'1152921504606846976'`)
instead; PostgreSQL's native driver returns `BIGINT` and `NUMERIC` values as
text, so read values round-trip as strings. A fractional number is sent as a
double, and PostgreSQL keeps 15 significant digits when it stores a double in a
`NUMERIC` column, so write exact decimals (money, for one) as strings.

**Text cannot contain U+0000.** PostgreSQL text rejects the NUL character, so a
bound string that holds one throws `QueryInputError` before SQL execution. The
same checks reject ill-formed Unicode. HTTP maps query input errors to 400 and
reports field errors from `rule.string()` and `readRequiredString` as 422.
Supported PostgreSQL value errors, such as a VARCHAR length violation or an
invalid date, retain their driver cause and map to a neutral 400 response.
`limit` and `offset` accept non-negative safe integers. `limit(0)` selects zero rows, including single-record reads, projections,
batches, offset pages and cursor pages. Empty batches still check lock and transaction requirements.
Offset pagination counts and pages within the configured window. For example,
`offset(10).limit(5).paginate({ page: 2, perPage: 3 })` skips 13 rows and returns
at most two more, with a total of at most five. A zero-limit page reports zero.
For cursor pages, the limit caps the rows available after the supplied cursor
on that call. Use `chunkById` to enforce one total limit over an entire traversal.
Keyset pagination rejects queries with an explicit limit or offset. Use its
`perPage` option to set the page size.

**Ordering directions are `asc` or `desc`**, in any letter case. Any other value,
including surrounding whitespace, throws `TypeError` instead of ordering
ascending; validate a direction taken from a query string before passing it.

**`whereExists(sql, params)` numbers its own placeholders.** `$1` is the
fragment's first parameter; the builder renumbers it after the parameters
bound before the fragment. Placeholders inside quoted strings, quoted
identifiers, dollar-quoted text and comments are left as written. A
placeholder outside `1..params.length` throws `RangeError`, and unterminated
quoting throws `TypeError`. `withSubqueryCount` follows the same rules.

**Operands are not checked against column types.** A table definition lists
column names only, and typed model fields such as `field.number()` and
`field.timestamp()` are TypeScript types with no runtime column type. A model
filter's declared types reject a Date for a `field.number()` column at compile
time. A table predicate, a cast, or a JavaScript caller can still pass one,
and PostgreSQL rejects the bound value. The call then fails with
`PersistenceError` (`code: 'DATABASE_OPERATION_FAILED'`, message
`Database operation failed.`). Its `cause` is the driver error, for example
`PostgresError: invalid input syntax for type integer: "2026-12-17T17:24:04.371Z"`
for `{ id: new Date() }` or `{ id: op({ gt: new Date() }) }` on an integer column.
No rows change. Model `casts` convert written and loaded values, not filter
operands, so convert a Date to the column's representation (for example
`date.getTime()` for epoch milliseconds) before filtering a non-temporal column.

**Undefined is an error, never an omitted predicate.** This includes object values,
operator operands, array members, sparse arrays and row-comparison values.
`where({ owner_id: undefined })` throws `QueryInputError` before SQL execution.
Build optional filters explicitly:

```ts
const query = Note.query();
if (categoryId !== undefined) query.where({ category_id: categoryId });
const rows = await query.get();
```

Omit an absent filter only when broadening the query is intended. A missing
authorization/tenant identifier should reject the request. Use null explicitly
when the intended predicate is SQL null.

| Terminal                                        | Result                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `get()`                                         | Model array, with requested relations.                                       |
| `first()`, `find(id)`, `findOrFail(id)`         | One model/null, or a not-found error for `findOrFail`.                       |
| `count()`                                       | Count without loading models.                                                |
| `value(column)`, `pluck(column, keyBy?)`        | Scalar/null, value array, or keyed Map.                                      |
| `update(values)`, `delete()`                    | Set-based write, returns affected-row count; no per-model observers/effects. |
| `paginate({ page, perPage })`                   | Offset page with count metadata.                                             |
| `keysetPaginate({ perPage, orderBy, cursor? })` | Compound ordering ending in the unique primary key; non-null scalar keys.    |

Explicitly selected models also expose `cursorPaginate({ perPage, cursor? })` for primary-key
pages. Table queries expose `cursorPaginate`, `project(columns, limit?)`,
`projectKeyset(columns, options)` and `sumBy(groupColumn, valueColumn)`; grouped sums
return `{ value, sum }` records with sum as database text/null. Reapply explicit
ownership predicates when choosing a raw table query.

Use `await DB.table(notes).project(['id', 'body'])` for plain selected rows.
For paged or batched results, `DB.table(notes).select(['id']).paginate({ page: 1, perPage: 20 })`
reads a detached selection. Both model and table selections capture the query
when you call `select`. Later changes to the original builder leave that selection
unchanged. The original query still returns full rows. TypeScript
only guarantees fields known to be present in the selection. Expression descriptors
return opaque objects, since aliases can change the shape. Full-row `withOptions()`
rejects `select`. Use `projectKeyset` for projected keyset pages.

Model-query updates apply assignment, casts, timestamps and registered query
scopes. Raw table writes have a separate contract and bypass model assignment,
casts and instance observers. Eager-loaded model queries cannot perform conditional
writes. Explicit projections are not filtered by `$hidden`.

## Write contract

| Write path                                                   | Model handling                                              | Model `transformWrite`                      | Row effects |
| ------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------- | ----------- |
| Instance create and save                                     | Assignment rules at input, casts, timestamps, observers     | Once per written payload                    | Yes         |
| Model `insertMany` and query `update`                        | Assignment, casts and timestamps without instance observers | Once per input row or shared update payload | No          |
| Direct table writes (including inserts, updates and upserts) | None                                                        | None                                        | No          |
| Conditional delete, pivot membership changes and raw SQL     | None                                                        | None                                        | No          |

A nonempty model batch, conditional update or conditional delete rejects before
SQL when its action requires a transactional listener or an after-commit
listener that needs individual records. Use instance writes within a transaction
for those effects. A registration that can operate on a count may opt in with
`registerBulk(affected, schedule)`. Automatic cache invalidation uses this path.
It schedules one invalidation per changed batch, honors tenant partitions and
discards rolled-back work. Failed and zero-row operations schedule nothing. A direct table write always leaves
invalidation and event delivery to its caller.

Every write path rejects a key that is not a declared column of the table with a
`TypeError` before SQL: create, `insertMany` rows, upsert, update and increment
values, and the keys a `transformWrite` hook returns. Misspelled and symbol keys are
never dropped silently, so a hook receives only declared columns.

A custom hook receives `(action, values, binding, operation)`. Inserts and upserts
use `created`, updates use `updated`. The operation identifies the write path.
Keep the transformation local to the supplied values. If an update needs the
original row, throw for `updateWhere` and `updateWhereReturning` and apply an
individual update inside a transaction with the row locked. One shared update
cannot produce a different value for each row. Models declaring this hook
reject SQL increments and decrements because the final value depends on stored data.

Instance increments run update observers and publish a row effect. Direct table
increments skip both. Deletion and restoration manage the deletion marker internally.
Instance deletes and restores publish effects for affected rows. For writes without automatic
invalidation, clear affected cache tags after commit. Use a transactional outbox
for durable delivery. See [application caching](BUILDING-APPS.md).

### Relationship aggregates

```ts
const products = await Product.query()
	.withCount('reviews')
	.withAvg('reviews', 'rating')
	.withSum('sales', 'amount', 'revenue')
	.withExists('inventory')
	.get();
```

These projections share one SQL request and respect related scopes. Read
`reviews_count`, `reviews_avg_rating`, `revenue` and `inventory_exists` with
`get`, `data` or `toObject()`. Each helper accepts an optional final alias.
Each alias must be distinct from projected columns and eager loads and fit the
PostgreSQL 63-byte identifier limit. Numeric projections require one target table
and a declared numeric column. A sum or average with no non-null values is
`null`; otherwise it is a number or exact decimal text. Counts are safe integers
and existence flags are booleans. Casts on a numeric projection or flag are
rejected. An existence flag also supports a polymorphic target.

## Batches and scopes

```ts
await Note.query().chunkById(200, async (batch) => {
	for (const note of batch) await note.update({ body: normalize(note.get('body')) });
	// Return false to stop; void/true continues.
});
```

`chunkById(count, callback)` seeks forward by the primary key. It avoids offset
skips when processing changes the matched rows. Keep the primary key unchanged;
grouped queries and projections without the primary key reject. Existing limits
bound total rows, and an offset applies only to the initial page. It is not a
database snapshot or one transaction across batches. Standard `chunk` seeks by
ascending primary key for plain queries. Custom ordering can require offset
pages with a deterministic tie breaker. Use `chunkById` when changing the result set.
`lazy(count?)` yields models asynchronously using bounded batches. Await all work
before the owning execution ends.

For class models, reusable query functions provide local scopes:

```ts
import type { ModelQuery } from '@getstrata/core/database/model';

function inCategory(query: ModelQuery<Note>, categoryId: number) {
	return query.where({ category_id: categoryId });
}

const rows = await inCategory(Note.query(), categoryId).get();
```

Class authoring ignores Laravel-style `scopeX` methods and rejects static
`$scopes` during registration. Table-backed `defineModel` declarations accept explicit
`scopes: [query => query.where(...)]`. Those registered predicates compose as
protected AND groups; later OR conditions cannot escape them. Query scopes are
not database RLS. A qualified read does not authorize a later instance/by-id write.
Use predicates on the actual write or lock and mutate the qualified row inside
one transaction. Direct `DB.table(...)` access bypasses model global scopes.

## Soft deletes

Declare a nullable deletion field and `softDeletes: true` in `defineModel`
options; the default column is `deleted_at`. For another declared field use
`softDeletes: { column: 'archived_at' }`. Add the corresponding column in the
migration (`table.softDeletes()` creates nullable `deleted_at`).

Ordinary reads and relations hide deleted rows. `withTrashed()` includes them;
`onlyTrashed()` selects only deleted rows. Instance `delete()` and model-query
`delete()` mark the configured column. Load a trashed model with
`withTrashed().findOrFail(id)` and call `restore()` to clear it.
Restore a trashed instance before saving edits. By-id updates on a deleted row
raise `RecordNotFoundError` through the model. Successful soft deletes update the
instance marker. A permanent delete clears `$exists`. Rollback restores both. Restore and force-delete hooks
follow the [model lifecycle](DATABASE.md#select-models-from-the-current-session);
bulk and table writes do not fire per-instance observers.

## Relationship methods

Define these on the model class and register every target. A target may be a class
or a lazy `() => Class` reference for circular imports.

| Method                                                                               | Key arguments after target                                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `hasMany(Target, foreignKey?, localKey?)`                                            | Foreign key on children, local parent key; returns a collection.       |
| `hasOne(Target, foreignKey?, localKey?)`                                             | Same key direction; returns one child/null.                            |
| `belongsTo(Target, foreignKey?, ownerKey?)`                                          | Foreign key on this model, referenced target key; returns parent/null. |
| `belongsToMany(Target, pivotTable?, foreignPivotKey?, relatedPivotKey?)`             | Pivot table and its two foreign keys.                                  |
| `hasManyThrough(Target, Through, firstKey?, secondKey?, localKey?, secondLocalKey?)` | Through-to-parent FK, target-to-through FK, parent key, through key.   |
| `morphMany(Target, morphName, typeKey?, idKey?, morphType?)`                         | Collection with polymorphic type/id columns.                           |
| `morphOne(Target, morphName, typeKey?, idKey?, morphType?)`                          | Single polymorphic child/null.                                         |
| `morphTo(typeMap, morphName, typeKey?, idKey?)`                                      | Explicit allowed type-to-model map; morphName is required.             |

Defaults derive keys from the declared tables/primary keys. Specify keys explicitly
for a differing schema. Morph type strings must match the configured map.
Relationship reads support filters/order and remain in the selected execution.
For raw table relationships, pass a related table query from the same live
session. Registration captures the relationship keys, explicit options and
related query, including its filters, soft-delete settings, ordering and
nested eager loads. An eager alias cannot replace a declared column.
Keep the grouping key for a through relation (`throughParentKey`, default
`__through_parent_id`) distinct from both target columns and nested aliases.
PostgreSQL limits this key to 63 bytes. Relationship filters further restrict
the query. Bounds apply per parent and the smaller limit wins. In many-to-many
loads, several joined rows for one target consume only one position per actual
pivot membership. Distinct pivot rows for that same target remain distinct.
Specify ordering, offset and lock in one place. Conflicting settings, grouping, projections and
unsupported through-table locks fail explicitly. When supplying owner rows
directly to a reverse or pivot loader, start with a fresh owner query.

Missing source keys return empty reads. Use distinct aliases for explicit eager
loads. On a persisted model, await `associate(parent)` or `dissociate()` to write
the foreign key immediately. These targeted updates preserve pending edits,
invalidate loaded relations and skip model timestamps and observers.
Many-to-many writes include `attach(ids)`, `detach(ids?)`, `toggle(ids)`,
`sync(ids)`, `syncWithoutDetaching(ids)` and `withPivotValues(values)` for extra
pivot write columns. `sync` replaces this parent’s memberships; use `syncWithoutDetaching` to add only missing memberships and keep others.
`detach()` removes this parent's pivot rows; it does not
delete related records. Declare pivot uniqueness/foreign keys in a migration.
Relation writes and application authorization are separate concerns.

## Schema and migrations

Use `defineMigration` from `@getstrata/core/database/migrations`.
Its `up(schema)` and `down(schema)` callbacks build a plan, which executes after
the callback completes. The runner defaults to one PostgreSQL transaction per
migration, with a transaction advisory lock and a state recheck before applying.
Set `transactional: false` for commands such as CREATE INDEX CONCURRENTLY; the
opt-out applies to both directions. Keep names/applied files stable.

| Blueprint column method               | PostgreSQL shape                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `id(name = 'id')`                     | SERIAL (generated 32-bit sequence), primary key.                                |
| `bigId(name = 'id')`                  | BIGSERIAL (generated 64-bit sequence), primary key.                             |
| `integer(name)`, `bigInteger(name)`   | Integer columns without generated values.                                       |
| `uuid(name)`                          | Native UUID; supply its value in application code.                              |
| `string(name, length?)`, `text(name)` | VARCHAR(length), or TEXT when length is omitted; positive length when supplied. |
| `boolean(name)`                       | Native BOOLEAN.                                                                 |
| `decimal(name, precision?, scale?)`   | PostgreSQL NUMERIC with optional precision and scale.                           |
| `float(name, precision?)`             | DOUBLE PRECISION by default, FLOAT(precision) when supplied.                    |
| `date(name)`, `time(name)`            | Native DATE and TIME.                                                           |
| `enum(name, values)`                  | TEXT with a column-local CHECK for permitted values.                            |
| `binary(name)`                        | BYTEA.                                                                          |
| `timestamp(name)`                     | TIMESTAMPTZ.                                                                    |
| `json(name)`, `jsonb(name)`           | Both compile to native JSONB.                                                   |
| `foreignId(name, type = 'bigint')`    | Foreign-key BIGINT, or INTEGER when passed `'integer'`.                         |
| `timestamps()`                        | created_at and updated_at with NOW() defaults.                                  |
| `softDeletes()`                       | Nullable deleted_at; enable the model policy separately.                        |

Columns are non-null by default. Chain `nullable()`, `notNullable()`,
`primary()`, `unique()`, `default(value)`, `defaultRaw(sql)` and
`check(sql)`. Raw SQL expressions are trusted migration code, never request input.
Use `foreignId('category_id').constrained('categories').cascadeOnDelete()`, or
`references(table, column)`; pass the table explicitly rather than assuming
pluralization. `nullOnDelete()` also needs a nullable column.

PostgreSQL checks and cascades foreign keys without row-level security. Between
tenant-owned tables, use `foreignId('task_id').constrainedToTenant('tasks')`.
It compiles to `FOREIGN KEY (tenant_id, task_id) REFERENCES tasks (tenant_id, id)`, so a
row can only reference a parent of its own tenant, a foreign id fails like a missing one,
and a delete cascades only within the tenant. `nullOnDelete()` clears only the reference
column (`ON DELETE SET NULL (task_id)`). The parent needs `unique(['tenant_id', 'id'])`;
`schema.createTenantTable(name, callback, tenantColumn?)` creates the tenant key, adds the
tenant-qualified uniqueness constraint and enables forced RLS. Pass independently named
tenant columns as the second and third arguments to `constrainedToTenant` when needed.
A key that intentionally crosses ownership, such as one to the account directory, is
`foreignKey(['user_id'], 'users', ['id'], { acrossTenants: true })`, which the
[schema check](TENANCY.md) accepts.

Table methods include `primary(columns)` for composite keys, `unique(columns, name?)`,
`index(columns, { name?, order?, concurrently? })`,
`partialIndex(columns, where, nameOrOptions?)` (options: name/unique),
`ginIndex(column, name?)`,
`foreignKey(columns, table, referencedColumns, { name?, onDelete? })` and
`check(expression, name?)`. Foreign-key actions are cascade, set null or restrict.
Use `dropColumn`, `dropIndex`, `dropSoftDeletes` in alter plans.
`schema.create`, `schema.table`, `schema.drop` enqueue table operations.
Drop uses CASCADE. Review dependent data before rollback. Unsupported alteration
plans reject. For raw DDL, await `Schema.run(db, callback)` before data
changes that depend on the new schema.

## Factories

`defineFactory` declares construction. `Factory.from(definition, dependencies?)`
builds the factory. For a fixture definition with a persistence callback, use
`createFactory({ definition, persist })`.

`make(overrides?)` returns in-memory attributes. `create(overrides?)` returns
the result of the persistence callback and awaits child creation and
`afterCreating` callbacks. Generated model factories return hydrated model
instances from `create()` and resolve the model in the live scope. `count(n)`
produces arrays for both methods. An uncounted factory returns one result.
Omit a generated numeric primary key to use the database sequence. Factory
persistence preserves explicitly supplied keys, including zero.

Builders support `state(valuesOrFunction)`, `sequence(...items)`, `afterMaking`,
`afterCreating`, `for(parent, foreignKey?)` and `has(childFactory, foreignKey?)`.
Use `makeMany([{ title: 'A' }, { title: 'B' }])` or `createMany(records)`
when each row has its own overrides. The input length replaces `count()`.
Creation runs each full callback and child lifecycle in order and stops on
the first failure. Wrap persistence in a transaction for all-or-nothing writes.

With a model parent, an omitted foreign key uses the parent table convention.
The parent key comes from the model's declared primary key, including custom
keys. Supply the exact child column name for a custom foreign key such as
`product_sku`. Plain records require an `id` value and an explicit foreign key.
Keep parent and child writes in the same `DB.transaction` for atomicity.

## Query diagnostics for development and tests

```ts
const products = await DB.expectsDatabaseQueryCount(2, () => Product.query().with('reviews').get());
await DB.detectNPlusOne(() => renderProducts(products));
await DB.preventLazyLoading(() => renderProducts(products));
```

All three callbacks are asynchronous-context local, nest independently, and
return the callback result. Counts include application SQL sent through Strata
sessions, including transactions and savepoints, excluding transaction control.
Only a successful callback triggers an assertion. Original exceptions propagate.
A failing diagnostic does not undo committed writes. Use these in tests or
during development, outside user-facing write paths.

`detectNPlusOne(work, threshold = 3)` flags a repeated SELECT statement shape
within the callback. It tracks the first 1,024 distinct SELECT texts during the callback
without inspecting parameter values or printing SQL. Intentional repeats can also trigger it; different SQL
shapes and queries outside Strata sessions may escape detection.
`preventLazyLoading` refuses implicit loads such as `await product.reviews()`.
Properties never issue queries. Explicit `.get()` or `.load()` remain available.
Prefer `.with('reviews')` for batches and `product.loaded('reviews')` in views.
