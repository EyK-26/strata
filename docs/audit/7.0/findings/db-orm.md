# ORM and query layer audit (area: db-orm)

Scope: `src/core/database` model*, query*, relation files (`modelRelation*`, `modelEagerLoaders`, `relations/*`,
`relationQueries`), `modelSerialization`, `modelObservers`, `modelPersistence`, `baseRepository`,
`repository{Reads,Writes,Aggregates,RelationLoaders}`, `factory`, `keyset`, `pluck`, `inflection`,
`src/core/pagination`, plus DATABASE.md, TENANCY.md and INTEGRATIONS.md where they describe the ORM.
Connections, pools, transactions, migrations and dialect drivers belong to another auditor. They appear here only
where the ORM depends on them.

All proof scripts live in `/tmp/claude-0/s/584444167283/scratchpad/audit/db-orm/`. They import framework code by
absolute path and use the shared harness `harness.ts`, which builds `createApplication` with `createDatabaseBindings`
and an optional SQL observer. Run each one from the repository root: `cd /home/user/strata && bun
/tmp/claude-0/s/584444167283/scratchpad/audit/db-orm/<file>.ts`. Captured outputs are in `out/`. Most scripts use
SQLite `:memory:`. The Postgres scripts need `PGPASSWORD=pw createdb -h localhost -U postgres audit_db_orm`
first; that database was dropped after the run. No Redis keys were used, nothing in the repository was modified,
and no worktree was created. Line numbers refer to the checkout as audited.

Counts: high 7, medium 14, low 4.

---

### DBO-01 An `undefined` filter value is dropped: `find(undefined)` returns the first row and `where({ owner_id: undefined })` returns every row
- Severity: high   Category: security
- Evidence: src/core/database/queryWhere.ts:137-140 drops an undefined value without a predicate:
  `if (filterValue === undefined) { continue; }`. `find`, `findOrFail` and
  `repository().findById` all build `where({ [pk]: id })` and go through it. No tsconfig sets
  `exactOptionalPropertyTypes`, so `where({ owner_id: maybeUndefined })` type-checks.
- Proof: `bun undefinedFilter.ts` (SQLite, 3 invoices owned by 100/200/300)
  ```
  find(undefined)                     -> { id: 1, owner_id: 100, amount: 5000 }
  findOrFail(undefined)               -> { id: 1, owner_id: 100, amount: 5000 }
  where({owner_id: undefined}).get()  -> [ {id:1,...}, {id:2,...}, {id:3,...} ]
  repository().findById(undefined)    -> { id: 1, owner_id: 100, amount: 5000 }
  SELECT "invoices"."id", "invoices"."owner_id", "invoices"."amount" FROM "invoices" LIMIT 1 []
  SELECT "invoices"."id", "invoices"."owner_id", "invoices"."amount" FROM "invoices" []
  ```
- Impact: this pattern fails open. `Invoice.find(params.id)` with a missing route parameter returns someone else's
  record. `where({ user_id: session?.userId })` for a signed-out caller returns the whole table. Column tenancy
  depends on exactly this kind of predicate (TENANCY.md:219: "Application resource queries must constrain their
  tenant column through the ORM"), so an unset tenant id leaks every tenant's rows. In Eloquent, `find(null)`
  returns null, `findOrFail(null)` throws, and `where('col', null)` compiles to `IS NULL`; none of them matches
  other rows.
- Simplest fix: in `buildQueryWhereClause`, throw `TypeError("Filter value for <col> is undefined")` on an
  undefined value. `find`, `findOrFail` and `findById` should reject a nullish id before building the query. Callers
  that meant "optional filter" must omit the key. Breaking, but only for code that relies on the bug.
- Effort: S

### DBO-02 `save()` on a new model mass-assigns trusted attributes: values set with `set()`, `firstOrNew` keys, observer edits and `relation.save()` foreign keys are dropped
- Severity: high   Category: correctness (data loss)
- Evidence: src/core/database/modelPersistence.ts:81-85, on the create path of `saveModel`:
  `filterMassAssignable(ModelClass.$fillable, ModelClass.$guarded, port.attributes())`. This runs after the
  `saving` and `creating` observers (lines 47-51) and applies to every attribute on the instance. The update path
  (line 72) does not filter, and neither does `create()` (`createOwnedModel`, line 175, filters only the
  caller's input and then merges forced values). `HasMany.save(model)` sets the foreign key with `set()` and calls
  `save()`, so the key is dropped when it is not fillable. The generated factory template
  (packages/strata-cli/src/scaffold/makeFactory.ts:82) persists through `session.model(X).create(values)`, so
  non-fillable factory fields are dropped too.
- Proof: `bun saveDropsSet.ts`, `bun relationSave.ts`, `bun observers.ts` (SQLite; `$fillable = ['title']`)
  ```
  new+set(owner_id 42)+save -> { id: 1, title: "hello", owner_id: null }
  firstOrNew({owner_id:7}) in memory -> { owner_id: 7, title: "x" };  after save -> { id: 2, title: "x", owner_id: null }
  existing set(owner_id 99)+save -> { id: 1, title: "hello", owner_id: 99 }
  INSERT INTO "posts" ("title") VALUES (?) ...
  relationSave: [ { id: 1, post_id: 1, body: "via create()" }, { id: 2, post_id: null, body: "via save(model)" } ]
  observers:    create() slug = slug-from-observer | new+save() slug = null
  ```
- Impact: the standard Eloquent pattern (`$m = new X; $m->owner_id = $user->id; $m->save()`) silently writes NULL,
  or fails a NOT NULL constraint. Ownership, tenant and foreign-key columns are exactly the ones kept out of
  `$fillable`, so they are the ones lost. `post.comments().save(comment)` creates orphans. Observer-generated slugs
  and UUIDs disappear on one of the two create paths, and the same instance behaves differently before and after
  its first save.
- Simplest fix: mass assignment protects untrusted input, not the instance. Drop the filter from the create path
  of `saveModel` (`update(values)`/`fill` already filter their input) and keep it only where external input
  enters: `update`, `fill`, `create(values)`, `firstOrNew`/`firstOrCreate` values. Add tests for new+set+save,
  `relation.save()` and creating-observer edits.
- Effort: S

### DBO-03 Repository `transformQuery` hook (the only global-scope mechanism) is skipped by every by-id and conditional write
- Severity: high   Category: security (tenant isolation)
- Evidence: `RepositoryHooks.transformQuery` is a root export (src/framework/public-api.ts:80;
  src/core/database/definitions.ts:97-101). It is applied by reads and aggregates (repositoryReads.ts:165,
  repositoryAggregates.ts:32/74/94/129/152, repositoryRelationLoaders.ts:127). It is never called by
  repositoryWrites.ts: `updateRowById` (325), `updateRowByIdOrThrow` (377), `deleteRowById` (395),
  `softDeleteRowById` (406), `forceDeleteRowById` (452), `restoreRowById` (497), `incrementRowById` (170),
  `executeConditionalWrite` (287). `grep transformQuery repositoryWrites.ts` finds nothing. The framework's own fixture uses this hook for tenant
  scoping (tests/fixtures/relationQueryConsumer.ts:94). No doc mentions the hook or this limit.
- Proof: `bun hookBypass.ts` (SQLite, hook adds `tenant_id = 7`; rows 2-4 belong to tenant 8)
  ```
  findById(2)            -> null
  count()                -> 1
  updateById(2)          -> { id: 2, tenant_id: 8, title: "overwritten" }
  query({id:3}).update   -> 1 row(s)
  deleteById(4)          -> true
  SELECT ... FROM "docs" WHERE "docs"."id" = ? AND "docs"."tenant_id" = ? LIMIT 1
  UPDATE "docs" SET "title" = ? WHERE "id" = ? RETURNING ...
  UPDATE "docs" SET "title" = ? WHERE "docs"."id" = ? RETURNING "id"
  DELETE FROM "docs" WHERE "id" = ? RETURNING "id" AS "deleted_id"
  ```
- Impact: an app that implements column tenancy or ownership the Laravel way (a global scope on the repository)
  gets reads that look isolated and writes that are not. A crafted id updates or deletes another tenant's row.
  `model.update()`/`delete()` go through the by-id path too, so a model loaded unscoped is written unscoped.
- Simplest fix: apply `ports.transformQuery({ where: { [pk]: id } })` in every by-id and conditional write, then
  build the WHERE from the transformed plan, as reads do. Document the hook in DATABASE.md as the global-scope
  mechanism and state its coverage. Add a hook-bypass matrix test covering every write method.
- Effort: M

### DBO-04 `belongsToMany.sync()` is not atomic, loses every pivot row when the attach fails, and resets pivot columns on retained rows
- Severity: high   Category: correctness (data loss)
- Evidence: src/core/database/relations/belongsToMany.ts:444-455. `sync` calls `plan.detach()` (deletes every pivot
  row for the parent, autocommit) and then `plan.attach(ids)`, which opens its own transaction (line 187). There
  is no diff, so retained rows are deleted and re-inserted with column defaults. Reads load every pivot row into
  memory and then bind one parameter per related id (`relatedQuery`, 238-257), and there is no `limit()`. The
  pivot SQL is duplicated in modelEagerLoaders.ts:253-271 and repositoryRelationLoaders.ts:342-352.
- Proof: `bun pivotSync.ts` (Postgres; pivot has `added_by text default 'alice'`, FK to tags)
  ```
  before: post 1 -> tags 1,2
  sync([1,2,999]) rejected: Operation conflicts with related records.
  after failed sync: []
  (script re-inserts (1,1,'bob'),(1,2,'bob'))
  after sync([1,2,3]) (1 and 2 unchanged): added_by "alice" on all three rows
  tag.posts().count() on 70k pivot rows -> REJECTED: query has too many parameters ... maximum of 65535 parameters
  tag.posts().limit(5).get() -> no limit()
  has(tags) count -> 70001   (the EXISTS path is fine)
  ```
- Impact: one bad id in a form submission (a deleted tag, a stale checkbox) wipes all of the parent's
  associations, and only an enclosing transaction would protect them. Pivot metadata (`added_by`, `created_at`,
  role scopes) is reset on every save of a multi-select. Popular tags cannot be counted or listed on Postgres.
  Eloquent's sync diffs, touches only the changed ids and runs in one transaction.
- Simplest fix: run `sync` in one transaction (`this.connection().transaction`). Read the current related ids,
  then `detach(current - wanted)` and `attach(wanted - current)`. Build reads, counts and `limit()` as one JOIN
  through the pivot (`SELECT r.* FROM related r JOIN pivot p ON ... WHERE p.fk = ?`) instead of two round trips
  with an IN list.
- Effort: M

### DBO-05 Eager loading, `whereIn` and pivot reads bind one parameter per key and fail on Postgres above 65,535 keys
- Severity: high   Category: performance / large data (outage)
- Evidence: queryWhere.ts:27 `buildInClause` adds one placeholder per value. The relation loaders collect
  every parent key and pass it as one IN list (repositoryRelationLoaders.ts:72, 137, 178, 204, 285, 342, 352). The
  same applies to morph loads and belongsToMany. Nothing chunks keys or uses `= ANY($1)`.
- Proof: `bun inLimit.ts` (70,000 authors with one book each)
  ```
  pgsql with(books) over 70000 parents -> REJECTED: Database operation failed. | query has too many parameters -
        the PostgreSQL wire protocol supports a maximum of 65535 parameters per query.
  pgsql whereIn( 70000 ids) -> REJECTED: (same)
  sqlite with(books) over 70000 parents -> 70000
  ```
- Impact: an export, report or backfill that loads 66k+ parents with a relation fails, and only in production on
  Postgres. SQLite in tests passes. Even below the limit, a 60k-placeholder statement is slow to parse and plan,
  and its text is large.
- Simplest fix: on Postgres, emit `col = ANY($1)` with one array parameter (typed via the column type). On
  MySQL and SQLite, split the key list into chunks of about 1,000 to 5,000 and merge the results in the loaders.
  Pair this with DBO-06 so callers do not load 66k parents at once in the first place.
- Effort: M

### DBO-06 No safe batch processing for model queries: no `chunk`/`chunkById`/`lazy` on `ModelQuery`, docs promise `chunkById`, and `chunk()` silently switches to OFFSET and skips rows
- Severity: high   Category: large data / DX
- Evidence: DATABASE.md:149 says "For background batches use `chunkById`, especially when processing changes the
  rows being read", but `ModelQuery` (modelQuery.ts) has no chunk, chunkById, each, lazy or cursor. The facade
  static `chunk` (modelFacade.ts:343) takes no query, so filters and eager loads cannot be applied. The repository
  `chunk` (repositoryReads.ts:245-290) uses keyset paging only when the ordering is a single ascending primary key
  (line 257). Otherwise it pages with `offset += count` (269-288), which skips rows when the callback changes the
  filtered column. The only escape hatches are `repository().query().chunkById` (plain rows, no models) or
  `keysetPaginate` in a hand-written loop.
- Proof: `bun chunkSkip.ts` (Postgres, 20,000 pending jobs; callback marks each page done)
  ```
  orderBy id asc (keyset path)         processed 20000/20000 in 20 pages, still pending: 0
  orderBy priority asc (OFFSET path)   processed 10000/20000 in 10 pages, still pending: 10000
  ```
- Impact: a Laravel developer reaches for `Model::where(...)->chunkById(500, ...)` and finds nothing. The obvious
  substitute (`query().get()` on the whole set) holds every model in memory (about 1.1 KB of heap per row, DBO-07).
  The repository `chunk` that does exist silently processes half the work when ordered by anything but the PK,
  with no error.
- Simplest fix: add `chunkById(size, cb)`, `lazyById(size)` (async iterator) and `each` to `ModelQuery`, built on
  the existing keyset `chunkById`, with hydration and `with()` per page. Make the repository `chunk` throw on
  non-PK ordering, or document it as "unsafe for mutation" and point to `chunkById`. Breaking only for the OFFSET
  fallback.
- Effort: M

### DBO-07 Model hydration costs about 18x a raw read, mostly four `structuredClone` passes per attribute
- Severity: high   Category: performance
- Evidence: `hydrate()` (modelFacade.ts:201-206) calls `snapshotAttributes` on the input and again for
  `original`. The Model constructor (model.ts:94-95) snapshots both again. `snapshotAttributes`
  (modelAttributes.ts:14-18) runs `structuredClone` on every value, including strings and numbers. Each row also
  runs `construct` with dependency validation (modelRegistry.ts, `invokeWithDependencies`/`assertServicePayload`)
  and the `retrieved` observer lookup (`hydrateRows`).
- Proof: `bun bench.ts` (Postgres, 100,000 rows of 8 columns incl. jsonb, numeric, timestamptz; best of 3) and `bun profHydrate.ts` +
  `bun summarizeProf.ts prof/<file>.cpuprofile`
  ```
  raw driver SELECT            105 ms   (1.05 us/row)
  repository findAll           114 ms
  projection select()          131 ms
  model query().get()         1917 ms   (19.2 us/row, heap +113 MB)
  toJSON() over models          120 ms ; JSON.stringify(models) 367 ms vs 133 ms for raw rows
  with('lines') on 10k parents  877 ms vs raw parents + one IN query 68 ms
  profile (summarizeProf.ts prof/CPU.*.cpuprofile, inclusive ms of 8951 sampled):
    hydrateRows 8233 > snapshotAttributes 7187 (87% of hydration) > structuredClone 5102;
    invokeWithDependencies (per-row construct) 3666; assertServicePayload 337; copyPlanValue about 9% of the eager path
  ```
- Impact: a 100k-row export or report spends about 1.8 s of CPU in hydration (most of it cloning) and uses about
  113 MB of extra heap.
  On a request path, a 5k-row list adds about 100 ms per request. The repository path is near raw speed, so this
  is avoidable overhead in the model layer only.
- Simplest fix: clone once at the boundary that needs it. Hydrated rows come straight from the driver and are
  owned by nobody, so `hydrate` can build `#attributes` without cloning and share the frozen (or lazily copied)
  object as `#originalAttributes`. Skip `structuredClone` for primitives (`typeof value !== 'object'`), which
  removes most of the cost by itself. Keep deep copies only for `toObject()` and dirty tracking of
  object-valued casts. Pin the "detached copy" invariants with tests first (CLAUDE.md item 5).
- Effort: M

### DBO-08 `firstOrCreate` race recovery fails inside a Postgres transaction (no savepoint)
- Severity: medium   Category: correctness / concurrency
- Evidence: modelFacade.ts:572-606 catches `isUniqueConstraintError` and re-runs the SELECT on the same
  connection. On Postgres the failed INSERT has already aborted the transaction, so the re-read fails. The same
  pattern applies to `updateOrCreate`.
- Proof: `bun firstOrCreateTx.ts` (Postgres, unique `name`; a BEFORE INSERT `pg_sleep(0.3)` trigger opens the
  window deterministically)
  ```
  in transactions:     [ "A: got id 1", "B: REJECTED Database operation failed. | cause: current transaction is
                          aborted, commands ignored until end of transaction block" ]
  outside transaction: [ "C: got id 3", "D: got id 3" ]
  ```
- Impact: the recovery path exists, but it only works where it matters least. Inside `db.transaction` (the normal
  case for request handlers that also write) a concurrent duplicate aborts the whole business transaction with a
  generic error.
- Simplest fix: wrap the INSERT in a savepoint when the session is inside a transaction (nested
  `transaction()` already exists), or use `INSERT ... ON CONFLICT DO NOTHING RETURNING *` and then SELECT
  (`upsertRow` already builds dialect-specific conflict SQL).
- Effort: S

### DBO-09 Each ORM call runs 4 to 8 nested execution operations: about 6x to 18x a raw statement on small queries
- Severity: medium   Category: performance / simplicity
- Evidence: every terminal goes through `assertActive` → `snapshotQueryPlan` (deep copy, queryPlanSnapshot.ts) →
  `binding.run` → `operations.operation` (sessionFactory.ts), which records a task in the resource journal. Facade
  terminals call repository terminals, which call `findAll`/`firstOrNull` terminals, and each level opens another
  operation (baseRepository.ts `runTerminal` snapshots its arguments twice). The terminal-wrapper pattern is
  repeated about 15 times across modelFacade, modelQuery, repositoryQuery, baseRepository and relations/*.
- Proof: `bun opCount.ts` and `bun opOverhead.ts` (SQLite `:memory:`, 5,000 iterations after 200 warm-up)
  ```
  session.execute(select)          1 execution operation
  repository().findById(1)         4
  model.find(1)                    6
  model.update({body})             6
  model.create({body})             5
  query().with('tags').get() (2 SQL) 8
  find 286 us | repository findById 193 us | raw SELECT 45.7 us
  model.update 404 us vs raw UPDATE 22.6 us ; create 218 us vs raw INSERT 26.6 us
  ```
  The profile is dominated by resourceJournal/executionTasks frames, entered once per nested `binding.run`.
- Impact: on a fast database the framework, not SQL, is the bottleneck for chatty endpoints. A request that does
  50 small ORM calls pays about 10 to 15 ms of framework overhead.
- Simplest fix: open one operation at the outermost terminal and let inner calls detect that they are already
  inside one (a flag on the binding or `AsyncLocalStorage`). Snapshot the plan once per terminal. Collapse the
  terminal wrappers into one helper.
- Effort: M

### DBO-10 `count()` and `paginate()` are wrong on grouped queries: they return the first group's size, and `having` is ignored
- Severity: medium   Category: correctness
- Evidence: querySelect.ts:235-257 `buildCountQuery` emits `SELECT COUNT(*) AS count FROM t ... GROUP BY ...`,
  which returns one row per group. countRowsWhere (repositoryAggregates.ts:20-41) reads only `row?.count`, the
  first group. The count options type (`'withTrashed' | 'onlyTrashed' | 'joins' | 'groupBy'`) has no `having`.
  `paginateRows` (repositoryReads.ts:210-223) uses this count for `total`/`last_page`.
- Proof: `bun groupCount.ts` (6 rows, 3 regions)
  ```
  groupBy(region).count()             -> 2
  groupBy(region).having(...).count() -> 2
  groupBy(region).paginate meta       -> { page: 1, per_page: 2, total: 2, last_page: 1 }
  SELECT COUNT(*) AS count FROM "sales" GROUP BY "sales"."region"   (x3)
  ```
- Impact: grouped reports show a wrong total and lose every page after the first (here, 3 groups and
  `last_page: 1`).
- Simplest fix: when `groupBy` or `having` is set, count with
  `SELECT COUNT(*) FROM (SELECT 1 FROM ... GROUP BY ... HAVING ...) AS sub`.
- Effort: S

### DBO-11 `hasManyThrough` ignores the through model's soft deletes (lazy, eager and `withCount`)
- Severity: medium   Category: correctness / data exposure
- Evidence: modelRelationBuilders.ts:119-156 passes only `throughTable: throughTable.name` (line 149) to the
  relation, so the through table's `softDeletes` column is unknown. relationQueries.ts
  `buildHasManyThroughQuery` adds no `deleted_at IS NULL` for the join.
- Proof: `bun throughSoftDelete.ts` (country → users → posts, one user soft-deleted)
  ```
  live users in NL: 1
  lazy posts(): [ "by live user", "by soft-deleted user" ]
  eager with(posts): [ "by live user", "by soft-deleted user" ]
  withCount(posts): 2
  ... FROM "posts" INNER JOIN "users" ON "users"."id" = "posts"."user_id" WHERE "users"."country_id" IN (?)
  ```
- Impact: content from deleted or banned accounts keeps appearing through intermediate relations, and counts
  disagree with direct queries. Eloquent applies the through model's soft-delete scope.
- Simplest fix: pass the through model's table descriptor, not its name, and add
  `AND "through"."deleted_at" IS NULL` to the join when it has soft deletes.
- Effort: S

### DBO-12 The `json` cast parses strings a second time: stored JSON strings become numbers or make every read of the table fail
- Severity: medium   Category: correctness (availability of reads)
- Evidence: modelAttributes.ts:62-63 `case 'json': return typeof value === 'string' ? JSON.parse(value) : value;`.
  The Postgres driver already decodes `json`/`jsonb`, so a stored JSON string scalar arrives as a JS string and is
  parsed again. On writes (line 93), a string value passes through unencoded.
- Proof: `bun jsonCast.ts` (Postgres `jsonb` column with `$casts = { value: 'json' }`)
  ```
  raw driver values: [ [1, {a:1}, "object"], [2, "123", "string"], [3, "hello", "string"] ]
  id 2 stored JSON string "123" -> 123 number
  id 3 stored JSON string "hello" -> find() REJECTED: SyntaxError JSON Parse error: Unexpected identifier "hello"
  query().get() over the table -> REJECTED: JSON Parse error: Unexpected identifier "hello"
  create({value:"plain text"}) -> REJECTED: JSON Parse error: Unexpected identifier "plain"
  ```
- Impact: one row holding a JSON string (written by SQL, another service or an earlier release) makes every
  list query over that table throw. String values cannot be stored through the cast at all.
- Simplest fix: decide by driver and column. Parse only when the driver returns text for a JSON column (SQLite,
  MySQL text JSON), and on write always `JSON.stringify` for text-backed drivers. Store the decision on the table
  descriptor instead of guessing from `typeof`.
- Effort: S

### DBO-13 The `hashed` cast trusts any value that starts with `$2b$` or `$argon2...$` and stores it as plaintext
- Severity: medium   Category: security
- Evidence: modelAttributes.ts:33 `PASSWORD_HASH_PATTERN = /^\$(?:2[aby]?|argon2(?:i|d|id)?)\$/` checks only the
  prefix. A matching value skips hashing.
- Proof: `bun hashedCast.ts` (SQLite, `$casts = { password: 'hashed' }`)
  ```
  { email: "a@x", password: "$2b$12$t5jIYFnl...fAmO" }        (normal input, hashed)
  { email: "b@x", password: "$2b$my-plaintext-password" }      (stored verbatim)
  { email: "c@x", password: "$argon2id$x" }                    (stored verbatim)
  Bun.password.verify on stored value throws: Password verification failed with error "InvalidEncoding"
  ```
- Impact: a user who picks a password beginning with `$2b$` has it stored in clear text, and every later login
  throws instead of returning false (a 500 on the login path). The generated starter hashes passwords explicitly
  and does not use this cast, so the exposure is limited to apps that adopt the documented cast.
- Simplest fix: validate the full format (bcrypt: `^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$`; argon2: parse the
  PHC string), or ask the hasher, as Laravel does (`Hash::isHashed` plus `verifyConfiguration`). Better still,
  hash unconditionally in `set`/`fill` and provide an explicit `setRawHash()` for imports.
- Effort: S

### DBO-14 `hasOne` eager loading fetches every child row for each parent
- Severity: medium   Category: performance / large data
- Evidence: relations/hasOne.ts:35-40 wraps a `HasManyRelationQuery` (`type: 'hasMany'`), and eager loading
  delegates to it without the per-parent window that limited `hasMany` relations already get
  (repositoryReads.ts:172). `latestOfMany`-style relations therefore load the full child set.
- Proof: `bun hasOneEager.ts` (SQLite, 50 users × 2,000 orders each, `hasOne(...).orderBy({id:'desc'})`)
  ```
  50 users with('latestOrder'): 648 ms (898 ms on an earlier run); first latest id: 100000
  SELECT "orders"."id", "orders"."user_id" FROM "orders" WHERE "orders"."user_id" IN (?, ... x50) ORDER BY "orders"."id" DESC
  windowed equivalent: 50 rows in 85 ms
  ```
- Impact: a user list with `with('latestOrder')` reads and hydrates every order of every listed user. Memory and
  time grow with child history, not page size.
- Simplest fix: give eager `hasOne` the same `ROW_NUMBER() OVER (PARTITION BY fk ORDER BY ...) = 1` window that
  limited relations already use (`DISTINCT ON` on Postgres).
- Effort: S

### DBO-15 `paginate()` input is not validated or bounded: `perPage` up to 1e9 is accepted and fractional pages produce wrong offsets
- Severity: medium   Category: security (DoS) / correctness
- Evidence: repositoryReads.ts:210-236 computes `offset = (page - 1) * perPage` without checking the input.
  `buildPaginationMeta` (src/core/pagination/index.ts) does no validation. Only the generic "Query offset/limit"
  checks reject negatives. Keyset pagination caps `perPage` at 1,000 (keyset.ts); offset pagination has no cap.
- Proof: `bun paginateInput.ts`
  ```
  {"page":0,"perPage":10}         -> REJECTED Query offset must be a non-negative integer.
  {"page":1,"perPage":0}          -> REJECTED Query limit must be a positive integer.
  {"page":1,"perPage":1000000000} -> rows 100 meta {"per_page":1000000000,...} | ... LIMIT 1000000000 OFFSET 0
  {"page":1.5,"perPage":10}       -> rows 10 meta {"page":1.5,...,"last_page":10} | ... LIMIT 10 OFFSET 5
  ```
- Impact: `?per_page=1000000000` on a list endpoint loads and hydrates the whole table (at 19 µs/row, DBO-07). Page
  0 or a negative page, common from user input, returns an error that reads like an internal fault, where Laravel
  clamps to page 1.
- Simplest fix: in `paginate`, require integer `page >= 1` (or clamp to 1), integer `perPage` between 1 and a
  configurable maximum (default 100, matching common API guards), and throw a typed validation error otherwise.
- Effort: S

### DBO-16 `with()`, `has()` and `withCount()` call any method named by the string: `with('save')` inserts a row
- Severity: medium   Category: security / DX
- Evidence: modelRelationLoader.ts:61-73 `resolveModelRelation` does `Reflect.get(model, name)` and calls the
  method if it is a function. modelQuery.ts:759 calls it on a dummy instance. Nothing checks that the method
  returns a relation before it runs.
- Proof: `bun withName.ts` (SQLite)
  ```
  with('preview') -> TypeError: relationQuery.applyEagerLoad is not a function.
  with('save')    -> TypeError: relationQuery.applyEagerLoad is not a function.
     SQL issued: [ "INSERT INTO \"notes\" (\"created_at\", \"updated_at\") VALUES (?, ?) RETURNING ..." ]
  with('nope')    -> Error: Note has no relation method nope().
  rows in notes: [ { id: 1, body: null, ... } ]
  ```
- Impact: APIs that map `?include=` to `with()` (a common JSON:API pattern) let a GET request insert, delete or
  run any zero-argument method, as a fire-and-forget write. Typos in relation names surface as an internal
  TypeError.
- Simplest fix: declare relations in a static registry (`static $relations = { posts: ... }`), or mark relation
  methods (a symbol on the returned query object) and check the mark without invoking unknown names. At minimum,
  refuse names defined on `Model.prototype` and validate the return value before using it.
- Effort: M

### DBO-17 Observer lifecycle has gaps: `created`/`deleted` fire for rolled-back writes, and `forceDelete()`/`restore()` fire nothing
- Severity: medium   Category: design gap / docs contradiction
- Evidence: modelObservers.ts runs callbacks inline, inside the transaction. `forceDeleteModel`
  (modelPersistence.ts:125) and `restoreModel` (134) call no observers, and there are no `restoring`/`restored`/
  `forceDeleting` events. INTEGRATIONS.md:42 says "Model observers (`creating` / `created`) still run inside the
  transaction", but DATABASE.md:111 says "observers and declared repository effects follow their owning
  transaction's outcome". Commit-aware behaviour exists only in `defineModelListener`, a separate mechanism.
- Proof: `bun observers.ts` (SQLite)
  ```
  creating rolled back
  created id=1 (send welcome email here)
  tx threw: business failure
  rows after rollback: 0
  deleting 2 / deleted 2  (soft delete); forceDelete and restore: no observer output
  ```
- Impact: side effects placed in `created` (mail, cache busting, search indexing) run for rows that never
  existed. Cleanup in `deleted` never runs for force deletes. The two docs disagree about which behaviour to
  expect. Laravel provides `$afterCommit` / `ShouldHandleEventsAfterCommit` plus `restoring/restored/forceDeleting/
  forceDeleted`.
- Simplest fix: add an `afterCommit` option per observer (reusing the listener queue), fire
  `forceDeleting/forceDeleted/restoring/restored`, and correct DATABASE.md:111.
- Effort: M

### DBO-18 In-memory model state drifts from the database: `associate`, `delete`, `forceDelete` and `withTrashed()` models
- Severity: medium   Category: correctness / DX
- Evidence: relations/belongsTo.ts:204-222. `associate`/`dissociate` call `repository.updateById` immediately.
  They neither set the attribute on the model nor touch `updated_at` or run observers. `deleteModel`
  (modelPersistence.ts:101-123) sets neither `exists=false` nor `deleted_at`. Updates by id append
  `deleted_at IS NULL`, so a model loaded with `withTrashed()` cannot be updated, and the error is a plain
  `Error("docs 1 was not found.")`, not `RecordNotFoundError` (repositoryWrites.ts:377).
- Proof: `bun associate.ts`, `bun trashedWrites.ts`
  ```
  associate: in memory post_id: 1 | c.post().get(): one | db row: { post_id: 2, updated_at: null } | observer events: []
  delete() -> true | in-memory after delete: exists true deleted_at null
  withTrashed().find() then update() -> REJECTED: docs 1 was not found.
  after forceDelete(): exists true ; save() after forceDelete -> REJECTED: docs 2 was not found.
  ```
- Impact: code that calls `comment.post().associate(p)` and then reads `comment.post_id`, or serializes the
  model, returns stale data. Admin "edit trashed record" screens cannot save. Eloquent's `associate` only sets the
  attribute and lets `save()` write it.
- Simplest fix: make `associate`/`dissociate` set the foreign key in memory (the write happens on `save()`), or
  write through `model.update()`. Update `exists`/`deleted_at` after `delete`/`forceDelete`. Let by-id updates of
  a model loaded `withTrashed()` skip the soft-delete predicate, and throw `RecordNotFoundError`.
- Effort: S

### DBO-19 Duplicated mechanisms and type erasure: three model-declaration paths, four event systems, six eager-loading entry points
- Severity: medium   Category: SOLID / simplicity
- Evidence (by reading):
  - Model declaration: class `defineModel({table, fields})` (timestamps on, no scopes, no dependencies, no
    dehydrate; modelAuthoring.ts reads only fillable/guarded/casts/timestamps/hidden/visible/appends/aliases/
    observers, with the comment "Static scopes are deliberately not executed"). Definition
    `defineModel({name, repository, dependencies, attributes, construct})`. `createModel(...)` (timestamps
    default off, scopes supported; modelDeclaration.ts). Both `defineModel` forms share one name, overloaded on
    the presence of `fields`.
  - Events: model observers (inline), repository effects (transactional and afterCommit), `defineModelListener`
    (commit-aware), and eventBus.
  - Eager loading: `query().with`, `model.load`, `loadHasMany/loadHasOne/loadBelongsTo/loadBelongsToMany` (explicit
    repositories), repository relation loaders, relation-query `applyEagerLoad`, and `setLoaded`. There are two
    relation representations (descriptors in relationships.ts and query classes in relations/*), and the pivot SQL
    is written three times (DBO-04).
  - Reading in batches: paginate, cursorPaginate, keysetPaginate, chunk, chunkById, with different validation
    (DBO-15) and different cursor semantics.
  - Casts: the ratchet allows 86 single casts (scripts/check-type-casts.ts). By AST count (`bun castCount.ts`),
    47 of 87 are in src/core/database. Top files: modelQuery 6, modelAuthoring 6, modelRegistry 5, modelFacade 4,
    model 3, relations/shared 3. This extends RP-03. Most stem from statics typed `this: object` and
    `modelStatics(this)` lookups that erase the model type at the facade boundary.
- Impact: each path has its own defaults and gaps (DBO-02 and DBO-17 come from paths that disagree). Learners
  cannot tell which API is canonical, and fixes must be applied several times.
- Simplest fix: choose the class form as the only public declaration and fold `createModel` scopes and
  dependencies into it. Make `model.load` and `query().with` the only eager-loading API. Generate the facade
  statics from one typed `ModelStatics<T>` interface to remove the erasure casts. Mark the rest internal. Breaking.
- Effort: L

### DBO-20 Eloquent developers miss common operations: no bulk insert, no model `increment`/`refresh`/`isDirty`, no eager-load constraints, and relation names are untyped strings
- Severity: medium   Category: DX
- Evidence (by reading modelQuery.ts, model.ts, modelFacade.ts, relations/*):
  - `ModelQuery` lacks chunk/chunkById/lazy, `exists`, aggregates (`sum`/`avg`/`max`), `update`/`delete`,
    `increment`, `firstOrFail`, `latest`/`oldest`, `distinct`, `whereBetween`/`whereLike`/`whereColumn` and raw
    select/order fragments.
  - `Model` lacks `increment`, `refresh`/`fresh`, `isDirty`/`wasChanged`/`getChanges`, `touch`, `replicate` and
    `loadMissing`/`loadCount`. There is no collection-level `load`, so `bun nplus1.ts` shows a loop of
    `user.load('posts')` issuing 21 queries for 20 users.
  - `createMany` is a `Promise.all` of single inserts (relations/hasMany.ts). There is no multi-row INSERT
    anywhere. `upsert` and `incrementById` exist only on the repository, for single rows.
  - `with()` accepts `string | string[]` only, so there are no constraint closures
    (`with(['posts' => fn ($q) => ...])`). Pivot columns are not readable. Relation names are untyped strings:
    a typo compiles and fails at runtime (DBO-16).
  - `console.log(model)` prints methods, not attributes, because attributes live in private fields.
- Impact: developers drop to `repository()` or raw SQL for routine work, which bypasses observers, casts and
  hooks. Seeding 10k rows with `createMany` issues 10k INSERTs.
- Simplest fix: add, in order of value, `chunkById/lazyById`, `exists`, query `update/delete/increment`, a
  multi-row `insert(rows)` (one statement per batch of about 1,000), `refresh`, `isDirty`, eager constraints
  (`with({ posts: (q) => q.where(...) })`) and a `[Symbol.for('nodejs.util.inspect.custom')]`. Type relation
  names as `keyof` the model's relation methods.
- Effort: L

### DBO-21 ORM documentation is incomplete and partly wrong: `chunkById`, `Note.query()`, soft deletes, scopes and observers
- Severity: medium   Category: docs / DX
- Evidence (by reading):
  - DATABASE.md:149 recommends `chunkById`, which does not exist on model queries (DBO-06).
  - TENANCY.md:219 uses `Note.query().where({ tenant_id: ... }).get()`, but class models have no static
    `query()`: the code needs `database.model(Note).query()`. Proof: `bun noteQuery.ts` prints
    `typeof Note.query = undefined | typeof Note.find = undefined` and
    `Note.query() -> TypeError Note.query is not a function.`
  - DATABASE.md:111 contradicts INTEGRATIONS.md:42 on observers (DBO-17).
  - Soft deletes (`withTrashed`/`onlyTrashed`/`restore`/`forceDelete`), observer declaration (`$observers`),
    scopes, `sync/attach/toggle`, `whereHas`/`withCount`, morph relations, the `transformQuery` hook and casts are
    not documented. DATABASE.md sends readers to source files ("consult model query types").
- Impact: the documented paths lead to a missing method and to an API that does not exist on class models.
  Important safety behaviour (soft-delete scope, the writes left unscoped by DBO-03) cannot be found in the docs.
- Simplest fix: add an "Eloquent to Strata" table and sections on soft deletes, observers (with their transaction
  semantics), scopes and relations, and fix the two wrong examples.
- Effort: M

### DBO-22 Database errors surface as "Database operation failed." with the cause hidden
- Severity: low   Category: DX / operations
- Evidence: errors.ts:25 `DATABASE_OPERATION_FAILED: 'Database operation failed.'`. `withDatabaseErrorHandling`
  wraps unknown driver errors in `PersistenceError` with only that message, and the driver text is visible only
  on `.cause`. Constraint errors map to equally generic texts ("Operation conflicts with related records.").
- Proof: DBO-05 and DBO-08 outputs. The useful text ("too many parameters", "current transaction is aborted")
  appears only after manually printing `e.cause`.
- Impact: logs and test failures do not show the actual problem unless the logger serialises `cause`. The safe
  public message is right for HTTP responses but wrong for developers.
- Simplest fix: keep the public message, but include the SQLSTATE and driver message in the error's `message` in
  non-production environments (or in a `detail` property that the logger prints).
- Effort: S

### DBO-23 Naive inflection derives wrong foreign keys and pivot names from table names
- Severity: low   Category: DX
- Evidence: inflection.ts:1-25 strips `ies`→`y`, `ses|xes|zes|ches|shes`→`` and a trailing `s`. Foreign keys are
  derived from the table name (`foreignKeyFromTable`), not the model name.
- Proof: `bun infl.ts`
  ```
  movies -> movy_id   series -> sery_id   news -> new_id   analyses -> analys_id
  people -> people_id children -> children_id quizzes -> quizz_id indices -> indice_id
  ```
- Impact: relations on such tables fail at runtime with "column does not exist" unless keys are passed
  explicitly. Laravel derives `movie_id` from the model class name.
- Simplest fix: derive default keys from the model class name (`snake(ModelName) + '_id'`), and add an irregular
  and uncountable list for table names.
- Effort: S

### DBO-24 Unquoted pivot lookup SQL, and relation aliases assigned with `Object.assign` can shadow model methods
- Severity: low   Category: robustness
- Evidence: relationQueries.ts:101 `SELECT * FROM ${relation.pivotTable} WHERE ${String(relation.foreignPivotKey)} IN (...)`
  is the only builder that does not go through `quoteIdentifier` (which validates
  `^[A-Za-z_][A-Za-z0-9_]*$`, sqlDialects.ts:22). The names come from code, not input. modelEagerLoaders.ts:67
  `Object.assign(owner, { [as]: loaded })` writes an own property named by the alias.
- Impact: a pivot named with a reserved word (`order`, `group`) or mixed case breaks. An alias such as `update`
  or `save` replaces the method on that instance.
- Simplest fix: build the pivot lookup with `quoteIdentifier`/`resolveQualifiedColumn`, and reject aliases that
  exist on `Model.prototype`.
- Effort: S

### DBO-25 Keyset `prev_cursor` echoes the current cursor; full-text matching hardcodes `'english'`
- Severity: low   Category: correctness / i18n
- Evidence: repositoryReads.ts:498 `prev_cursor: options.cursor ?? null`, the cursor that produced this page,
  not one that pages backward. querySelect.ts:62 and queryWhere.ts:119 hardcode `plainto_tsquery('english', ...)`.
- Impact: clients that follow `prev_cursor` reload the same page. Non-English full-text search uses the wrong
  stemmer and stop words, and fails to use a non-English `tsvector` index.
- Simplest fix: rename the field (`cursor`) or implement backward paging with reversed ordering, and add a
  `config` option to `tsMatch`/`tsRank`.
- Effort: S

---

## Checked and sound

- **Identifier quoting**: every column, table and alias in the SQL builders goes through `quoteIdentifier`, which
  validates `^[A-Za-z_][A-Za-z0-9_]*$` (sqlDialects.ts:22). Values are always bound parameters (`$n` on Postgres,
  `?` on SQLite and MySQL). The only exception is the code-supplied pivot lookup (DBO-24).
- **Eager loading batches correctly**: `bun nplus1.ts` gives `users.with('posts.comments','roles','avatar')` = 6
  queries, `morphTo` across 2 types = 3 queries, `with('post.author.roles')` = 5 queries, `withCount` = 1
  query. Loads are batched per level and grouped by constructor for morphs (modelRelationLoader.ts).
- Limited eager relations (`hasMany(...).limit(n)`) use a per-parent window rather than loading everything.
  `hasOne` does not (DBO-14).
- `whereHas`, `has` and `withCount` apply the related model's soft-delete scope. The through model's scope is not
  applied (DBO-11).
- Scope predicates are parenthesised (`protectWhere`), so `orWhere` inside a scope cannot escape it. Empty `IN ()`
  lists compile to a false predicate instead of a syntax error.
- Conditional `update`/`delete` on queries require at least one predicate, so an accidental table-wide write is
  refused.
- Keyset pagination validates `perPage` (1 to 1,000), requires the ordering to end with the primary key, rejects
  joins, grouping, offset and limit, and verifies cursors. On 2M Postgres rows, `bun bigPaginate.ts` gives first
  keyset page 4 ms, keyset after id 999,950 2 ms, offset page 20,000 173 ms, and `paginate` page 1 66 ms (dominated
  by COUNT).
- The repository and projection read paths run at near raw driver speed (114 ms and 131 ms vs 105 ms for 100k
  rows). `toJSON()` over models is cheap (120 ms for 100k).
- Mass assignment on `update(values)` and `create(values)` filters untrusted input. Models that declare neither
  `$fillable` nor `$guarded` refuse non-empty mass assignment (modelAttributes.ts:106). DBO-02 is the
  over-filtering case, not a bypass.
- Serialization: `$hidden`/`$visible`/appends are applied by `toJSON`/`toArray`, and `toObject` is documented as
  internal.
- Rollback leaves the database consistent, and a model obtained inside a finished transaction refuses further
  writes ("Database transaction scope is not active.", `bun rollbackState.ts`). Its in-memory attributes keep the
  rolled-back values, as in Eloquent.
- Conditional `query().update()` on 320k rows with `RETURNING pk` took 1,962 ms vs 2,669 ms for a raw UPDATE
  without RETURNING, with heap +17 MB (`bun chunkSkip.ts`). This is acceptable.

## Not checked

- MySQL. No `MYSQL_URL` was available, so the mysql2 paths (`mysqlMutation`, changed-rows readback, upsert) are
  covered by reading only.
- ORM behaviour under Postgres RLS tenancy mode.
- The compiled `@getstrata/core` package. All scripts import `src` by path.
