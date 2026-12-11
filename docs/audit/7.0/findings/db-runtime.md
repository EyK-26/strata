# Audit: db-runtime (database runtime, transactions, RLS, migrations)

Auditor area: `db-runtime`. Scope: `src/core/database` connection/pool/transaction/driver modules,
`migrations/`, RLS and tenant scoping (`src/core/tenant`), `src/bootstrap/databaseCommands.ts`,
`databaseReadiness.ts`, and the related docs. Models, queries and relations belong to another auditor.

Environment: HEAD `fd925219`, Bun 1.4.4 (`.bun-version` says 1.4.5), PostgreSQL 16.15. The shared Postgres
cluster was **down** at the start (stale pid after a container restart). I started it with
`pg_ctlcluster 16 main start` and left it running. All Postgres proofs ran in my own database
`audit_db_runtime` (dropped at the end). The restricted role is the existing `strata_app`, granted
privileges only inside that database. No MySQL server is available, so MySQL proofs use a recording
fake `mysql2` module plugged in through `resetMysqlLoaderForTests` (the real adapter code runs).
Scripts are in `/tmp/claude-0/s/584444167283/scratchpad/audit/db-runtime/`. Run each one with
`cd /home/user/strata && bun <script>`.

Severity counts: high 7, medium 11, low 7.

---

### DBR-01 No acquisition timeout: pool exhaustion and nested executions hang forever
- Severity: high   Category: bug
- Evidence: postgresNative.ts:16-22 (only `connectionTimeout`, which bounds the TCP connect, not waiting for a pooled connection); rawPostgres.ts:125-131 (`execute` calls `pool.unsafe` with no signal or timeout); sessionFactory.ts:81-99 (session `execute` passes no signal); transactionSession.ts:782-789 (checkout gets only the caller's signal, and only when `cancellableCheckout`); rawMysql.ts:166-180, 250-258 (MySQL `getConnection()` can never be cancelled); rawSqlite.ts:152-228 (a transaction holds the only slot).
- Proof: `poolExhaustion.ts` (pool max 2, two transactions holding connections, `connectionTimeout: 1`):
  ```
  execute (no signal): STILL PENDING after 4000ms (no acquisition timeout)
  transaction (no signal): STILL PENDING after 4000ms (no acquisition timeout)
  execute (request deadline 1s): STILL PENDING after 4000ms (no acquisition timeout)
  transaction (request deadline 1s): rejected after 1003ms:  Execution task failures.
  ```
  `nestedExecDeadlock.ts`: two requests on a 2-connection pool, each starting a job execution inside its transaction (this is what `QUEUE_DRIVER=sync` does: resilientQueue.ts:73-77 awaits `runQueueJob` → `invoke` → a new `app.run`) → `HUNG for 5s (no acquisition timeout, no error)`.
- Impact: when the database slows down or connections leak, requests pile up without bound instead of failing fast. HTTP requests carry no deadline, so only a client disconnect frees them. A sync-queue dispatch or inline listener inside a transaction can deadlock the whole process with no error or log. MySQL transactions cannot be cancelled even by an abort.
- Simplest fix: add a required pool `acquireTimeoutMs` (default around 5 s) that applies to `execute` and `checkout` on every driver: race `reserve`/`getConnection` against a timer and reject with a new `DATABASE_POOL_TIMEOUT` code. Pass the execution signal to plain `execute` as well. Detect checkout from inside an open transaction on the same pool and fail it. Breaking (a new failure mode).
- Effort: M

### DBR-02 The generated RLS policy defeats indexes: a full table scan for every tenant query
- Severity: high   Category: performance
- Evidence: enableTenantRls.ts:9-39 (`app_bypass_rls`/`app_current_tenant_id` are PL/pgSQL with `EXCEPTION WHEN others`, so they cannot be inlined and each call opens a subtransaction); enableTenantRls.ts:41-56 (`USING (app_bypass_rls() OR tenant_id = app_current_tenant_id())`); the same functions in src/db/migrations/0024, 0026; used by the starter through `generatedRlsBootstrapSql`.
- Proof: 1M rows, 1000 tenants, index on `tenant_id`, run as `strata_app` with `app.tenant_id=7`:
  ```
  generated policy:   Seq Scan on big  Filter: (app_bypass_rls() OR (tenant_id = app_current_tenant_id()))
                      Rows Removed by Filter: 999000   Execution Time: 2489.271 ms
  same query + explicit WHERE tenant_id = 7:                       5.8 ms
  inlinable LANGUAGE sql functions, same OR:   Seq Scan          308.0 ms
  policy USING (tenant_id = <inlinable sql fn>): Bitmap Index Scan  7.2 ms
  ```
- Impact: any query that relies on RLS for tenant filtering (lists, counts, pagination) scans every tenant's rows, so cost grows with total data rather than tenant size: about 350x slower at 1M rows. The users policy adds another OR (enableTenantRls.ts:64-76).
- Simplest fix: make the helpers `LANGUAGE sql STABLE` (inlinable, no exception block). Keep only `tenant_id = app_current_tenant_id()` in the policy for the runtime role, and grant bypass through a separate permissive policy `TO strata_bypass` (a dedicated role used through `SET LOCAL ROLE`) instead of an OR on a GUC. Ship it as a new migration helper. Breaking for the generated SQL.
- Effort: M

### DBR-03 RLS bypass is handed to every job, command and outbox listener, and works inside a tenant scope
- Severity: high   Category: security
- Evidence: scopedDatabasePolicy.ts:35-41, 92-102 (`bypass` and `identifier` are accepted with no capability check); job.ts:18 (`JobContext.policy` is the raw `ScopedPolicy`); queueServices.ts:153-160 (passed into every job attempt); jobRunner.ts:233-248 (even `tenantScope = 'database'` jobs, documented as "never the unscoped database", receive `policy`); persistenceInvocation.ts:23-29 (every command). Only HTTP restricts it, per route (httpPersistence.ts:241-256).
- Proof: `rlsPaths.ts`, connected as `strata_app` in a tenant-1 job execution:
  ```
  A. no policy (unscoped execute): []
  B. tenant 1 scope: [[1,5]]
  C. tenant 2 scope from tenant-1 execution: THROWN SYNCHRONOUSLY: Established tenant identity mismatch.
  D. bypass nested inside tenant-1 scope: [[1,5],[2,5]]
  E. raw set_config inside tenant-1 scope: [[2,5]]
  ```
- Impact: any job or listener can read and write every tenant's rows with one call, from inside a tenant-scoped transaction. Nothing declares or records it. TENANCY.md:76 ("Switching tenants inside an active transaction is rejected") holds only for the `tenant` kind. `identifier` gives the same cross-tenant reach on `users`. (E is inherent to GUC-based RLS; D is a framework capability leak.)
- Simplest fix: remove `bypass`/`identifier` from the policy handed to jobs, listeners and commands. Make them a separate capability granted by declaration (like HTTP's `identity` list), e.g. `static databasePolicies = ['bypass']` on a job, or an explicit system-actor policy name. Reject a `bypass` nested inside a `tenant` scope. Record bypass use in audit and metrics. Breaking.
- Effort: M

### DBR-04 Session-level settings survive on pooled connections: one `SET` leaks the RLS bypass to later executions
- Severity: high   Category: security
- Evidence: rawPostgres.ts:125-131 (unscoped `execute` runs on whichever pooled connection is free); rawPostgres.ts:64-88 (release does no `RESET`/`DISCARD`); enableTenantRls.ts:13,33 (policies trust whatever `app.bypass_rls`/`app.tenant_id` the session holds); scopedDatabasePolicy.ts:97-102 (the identifier scope does not set `bypass_rls` to false either). TENANCY.md:51 warns about "leftover pooled tenant/bypass settings", but nothing enforces it.
- Proof: `rlsPaths.ts` step F, pool max 1. One execution runs `SELECT set_config('app.bypass_rls','true', false)` (equivalent to a developer's `SET app.bypass_rls = true`, or an injected statement):
  ```
  F. later unrelated execution, no policy, same pooled connection: [[1,5],[2,5]]
  ```
- Impact: a single `SET app.tenant_id = …` written as `SET` rather than `SET LOCAL` (a common mistake from Postgres RLS tutorials), in any job or handler, silently gives unrelated later requests and jobs on that connection another tenant's scope or a full bypass, until the connection recycles (up to `maxLifetime` 3600 s).
- Simplest fix: bind the GUCs to the transaction. The scope sets `app.scope_xid = pg_current_xact_id()` locally, and the helper functions return NULL/false unless it matches the current xid. Also run `RESET ALL` (or `DISCARD ALL`) when a reserved connection is released. Not breaking for correct code.
- Effort: S

### DBR-05 Each RLS request pins a pooled connection for the whole handler, and the generated pool is fixed at 5
- Severity: high   Category: performance
- Evidence: httpPersistence.ts:276-282 (every non-identity business request under `rls` runs the entire handler inside `policy.run(... tenant ...)`, which is one `transaction`); scopedDatabasePolicy.ts:75; databaseCommands.ts:50-52 (`resolveDatabaseOptions` returns `{ driver: 'pgsql', url, max: 5 }` with no env override; the starter uses it at renderDatabase.ts:23). The repo's own fixture config reads `DB_POOL_MAX` (src/config/database.ts:17), but generated apps cannot.
- Proof: `rlsRequestPool.ts`:
  ```
  generated app pool options: {"driver":"pgsql","url":"<redacted>","max":5}
  15 concurrent requests with a 500ms handler took 1630ms (3 waves of 5)
  ```
- Impact: each process serves at most 5 concurrent requests that touch the database. Every outbound call inside a handler (mail, payment, S3) holds a connection and an open transaction. Combined with DBR-01, the 6th request waits without bound. Scaling means editing generated code.
- Simplest fix: read `DB_POOL_MAX` (and the timeouts) in `resolveDatabaseOptions` with a documented default (e.g. 10). Document that RLS requests are transaction-per-request, and offer a per-route opt-out so a handler can open the tenant scope only around its database work. Not breaking.
- Effort: S

### DBR-06 Generated `migrate` takes no lock: concurrent deploy runners apply migrations twice
- Severity: high   Category: bug
- Evidence: renderMigrations.ts:304 (`migrateDatabase(db, migrations)`, no options); runner.ts:216-230 (`advisoryLock` defaults to false); runner.ts:100-122 (the loser's upsert reports "not recorded" only after `up()` has run); runner.ts:232-275, 277-330 (rollback is never locked; fresh only when asked); advisoryLock.ts:7-19 (`pg_advisory_lock` only, so SQLite and MySQL fail). POSTGRES-PROVISIONING.md:38 shows `advisoryLock: true` with `max: 1`, but generated code does neither.
- Proof: `migrations.ts`:
  ```
  1. two concurrent deploy runners: rejected: Migration 0001_backfill was applied but not recorded. | applied 1
     up() ran 2 times; backfill rows = 2
  4. advisoryLock on SQLite: no such function: pg_advisory_lock
  ```
- Impact: two pods or init containers running `db:migrate` at once (common in Kubernetes and blue/green deploys) double-apply data migrations and fail the deploy after the damage is done.
- Simplest fix: make the lock unconditional inside the runner for migrate, rollback and fresh: Postgres `pg_advisory_xact_lock` in the migration transaction (see DBR-07), MySQL `GET_LOCK`, SQLite `BEGIN IMMEDIATE` on a lock row. Then delete the option. Breaking (option removed).
- Effort: S

### DBR-07 Migrations are not transactional even on PostgreSQL: a failure leaves a half-applied schema
- Severity: high   Category: bug
- Evidence: runner.ts:203-211 (each migration's statements and the history insert run as separate autocommit statements); databaseCommands.ts:138-157 (three different migration connection types: raw `Bun.SQL` pool, legacy MySQL adapter, legacy SQLite adapter). In contrast, the framework's own fixture runner uses one transaction plus `pg_advisory_xact_lock` (src/db/fixtureSchemaOwner.ts:72-87).
- Proof: `migrations.ts`:
  ```
  2. failing migration: type "nosuchtype" does not exist
     table left behind: mig_partial
     rerun after fixing the file: relation "mig_partial" already exists
  ```
- Impact: on the engine that supports transactional DDL, one bad statement needs manual schema surgery before the deploy can be retried, and history and schema disagree.
- Simplest fix: on Postgres and SQLite, run each migration and its history row in one transaction (on one reserved connection) under the transaction-scoped lock. Add a per-migration `transaction: false` opt-out for `CREATE INDEX CONCURRENTLY`. MySQL stays per-statement and is documented as such.
- Effort: M

### DBR-08 No statement, transaction or lock timeout; deadlines do not stop database work
- Severity: medium   Category: DX
- Evidence: bindings.ts:106-109 (allowed pgsql keys: `url,max,idleTimeout,maxLifetime,connectionTimeout`; MySQL only `max`); driverPorts.ts:48-51 (`TransactionOptions` has acquisition options only); DATABASE-SESSIONS.md "Cancellation stops new admission…". The framework sets `statement_timeout` only for its own metrics observations (ownedReadOnlyObservation.ts:116-119).
- Proof: `slowQuery.ts`:
  ```
  2s after a 1s deadline, server still runs the query: [{"state":"active","running":"00:00:01.991056"}]
  request settled: resolved after 4023ms
  option statementTimeout -> DATABASE_CONFIG_INVALID   (also idleInTransactionTimeout, queryTimeout)
  ```
- Impact: a slow query or a lock wait holds a pool slot (and, under RLS, a whole request) indefinitely. Operators must configure role-level settings outside the framework, and nothing documents that.
- Simplest fix: add `statementTimeoutMs`, `lockTimeoutMs` and `idleInTransactionTimeoutMs` connection options, applied with `SET LOCAL` at transaction start and as startup parameters for pooled connections. Add a per-transaction `timeoutMs` that issues `pg_cancel_backend` (MySQL: `KILL QUERY`) when the execution deadline passes.
- Effort: M

### DBR-09 Transient failures are not classified and there is no retry helper; the outbox carries a private copy
- Severity: medium   Category: DX
- Evidence: errors.ts:134-186 (deadlock 40P01/1213, serialization 40001, lock timeout 55P03/1205, `SQLITE_BUSY`, connection loss and refusal all become `DATABASE_OPERATION_FAILED`); databaseError.ts:61-74 (these become 500, with no 503/Retry-After for "database down"; `DATABASE_TRANSACTION_ROLLBACK_ONLY` becomes 409 Conflict whatever the cause); events/outbox/support.ts:58-79 (a private deadlock/serialization classifier and retry loop, sqlOutbox.ts:80-104).
- Proof: `deadlock.ts` and `deadlineError.ts`:
  ```
  rejected: PersistenceError(DATABASE_OPERATION_FAILED) -> PostgresError(ERR_POSTGRES_SERVER_ERROR)   [a 40P01 deadlock]
    HTTP mapping: InternalServerError 500
  database down: execute rejected: PersistenceError code=DATABASE_OPERATION_FAILED -> ERR_POSTGRES_CONNECTION_REFUSED
  transaction({ retries }) -> DATABASE_CONFIG_INVALID
  ```
- Impact: applications cannot tell retryable from permanent failures without digging into the non-enumerable `cause`. Load balancers see 500 instead of 503 during an outage. Two classifiers will drift (the outbox one misses 1205 and `SQLITE_BUSY`).
- Simplest fix: add codes `DATABASE_DEADLOCK`, `DATABASE_SERIALIZATION_FAILURE`, `DATABASE_LOCK_TIMEOUT`, `DATABASE_UNAVAILABLE`, `DATABASE_TIMEOUT` and an `isRetryable(error)` helper. Add `transaction(work, { retries })` that retries only when `data` is `rolled-back` or `not-started`. Map unavailable and timeout to 503. Have the outbox reuse it.
- Effort: M

### DBR-10 No isolation-level or read-only option; under RLS it cannot be set at all
- Severity: medium   Category: design gap
- Evidence: driverPorts.ts:48-51; transactionSession.ts:141-144 (unknown keys are rejected); scopedDatabasePolicy.ts:76-85 (the scope's first statement is a `SELECT`); rawMysql.ts:99-101 (the framework issues `beginTransaction()`, so MySQL cannot run `SET TRANSACTION` beforehand).
- Proof: `isolation.ts`:
  ```
  plain transaction, SET TRANSACTION first: ok
  RLS tenant scope (what every RLS request handler runs in): DATABASE_OPERATION_FAILED (cause: SET TRANSACTION ISOLATION LEVEL must be called before any query)
  transaction({ isolationLevel }) -> DATABASE_CONFIG_INVALID
  ```
- Impact: inventory, balance and booking logic cannot use SERIALIZABLE or REPEATABLE READ in RLS apps, or on MySQL at all, except through session-level settings that leak (DBR-04).
- Simplest fix: add `transaction(work, { isolation, readOnly })`, emitted as part of `BEGIN` (Postgres `BEGIN ISOLATION LEVEL …`, MySQL `SET TRANSACTION` before `START TRANSACTION`, SQLite: reject anything but serializable). Let `policy.run` accept the same options. Pair it with DBR-09 retries.
- Effort: S

### DBR-11 MySQL: every query costs three round trips
- Severity: medium   Category: performance
- Evidence: rawMysql.ts:182-193, 207-219, 266-267 (`SET time_zone` + `SELECT @@session.time_zone` before every `execute` and every checkout); mysqlNative.ts:149-174 (the pool already pins UTC once per new connection).
- Proof: `mysqlRoundTrips.ts`:
  ```
  one execute() sent: ["SET time_zone = '+00:00'","SELECT @@session.time_zone AS strata_session_timezone","SELECT id FROM notes WHERE id = ?"]
  one transaction sent: ["SET time_zone = '+00:00'","SELECT @@session.time_zone ...","BEGIN","UPDATE ...","COMMIT"]
  ```
- Impact: MySQL latency and database load are roughly 3x for single-statement work, and each `execute` also does a full getConnection/release cycle.
- Simplest fix: set `timezone: 'Z'` plus the session time zone once in the pool's `connection` handler (await it, and destroy the connection on failure). Run `execute` with `pool.execute` directly.
- Effort: S

### DBR-12 Two parallel database stacks; the legacy proxy routes queries into another database's transaction
- Severity: medium   Category: SOLID
- Evidence: legacy ambient-connection stack still exported from the root (public-api.ts:277-284, 327-329, 352, 423): connection.ts, connectionContext.ts (AsyncLocalStorage global), queryProxy.ts, mysqlConnection.ts (its own pool without `max`), sqliteConnection.ts, legacyNativeTransaction.ts (used only by those two), bunSql.ts (an alias). Migrations use it for MySQL/SQLite and raw `Bun.SQL` for Postgres (databaseCommands.ts:138-157). The application path uses `RawPool` + `DatabaseSession`. queryProxy.ts:6-9 + connectionContext.ts:18-20 return *any* active handle.
- Proof: `queryProxy.ts`:
  ```
  proxyA outside any transaction -> [{"name":"A"}]
  proxyA inside a transaction of database B -> [{"name":"B"}]
  ```
- Impact: there are two ways (three for migrations) to reach the database, with different error mapping (legacy `unsafe` throws raw driver errors), no RLS policy, no ownership checks and different pool settings. The public proxy silently reads and writes the wrong database inside another pool's transaction. legacyNativeTransaction is needed only while these adapters exist.
- Simplest fix: delete the legacy exports. Run migrations through `DatabaseSession` on one reserved connection (as `fixtureSchemaOwner.ts` already does), which also enables DBR-06/07. Breaking; document in UPGRADING.md.
- Effort: M

### DBR-13 `execute()` returns a different result shape per driver (Liskov)
- Severity: medium   Category: SOLID
- Evidence: driverPorts.ts:114-120 (`execute<Row>(): readonly Row[]` carries no result metadata); mysqlNative.ts:124-132 (a MySQL write's `ResultSetHeader` is wrapped as a fake row); rawSqlite.ts:89-95 (writes return `[]` and drop the change count); repositoryWrites.ts:42-59, 307-321 (callers branch on `driver`).
- Proof: `executeContract.ts`, the same `UPDATE` of 2 rows:
  ```
  pgsql: rows=[] length=0 count=2 affectedRows=undefined
  sqlite: rows=[] length=0 count=undefined affectedRows=undefined
  mysql: rows=[{"fieldCount":0,"affectedRows":2,"insertId":0,"changedRows":2}] length=1
  ```
- Impact: raw-SQL users cannot get affected rows portably, and the higher layers must special-case MySQL (and rely on `RETURNING` elsewhere). Drivers are not substitutable.
- Simplest fix: return `{ rows, affectedRows, insertId? }` from the port (`execute` keeps `rows` for compatibility, plus a `run()` for writes). SQLite takes the count from `query.run()` (`changes`), MySQL from the header, Postgres from `count`. Breaking at the port level.
- Effort: M

### DBR-14 The RLS scope costs six statements per request
- Severity: medium   Category: performance
- Evidence: scopedDatabasePolicy.ts:75-124 (BEGIN; read three previous GUCs; `set_config`; work; restore three GUCs; COMMIT). Restoring is pointless at the outermost level, where `is_local` values end with the transaction.
- Proof: `rlsOverhead.ts` (localhost, 500 requests):
  ```
  one-query request: unscoped 0.49ms, RLS-scoped 1.37ms (x2.8)
  ```
- Impact: about 5 extra round trips on every RLS request. With 1 ms network latency to a managed database, that adds about 5 ms per request before any business query.
- Simplest fix: when the selected session is not already in a transaction, issue `BEGIN` + one `set_config` and skip the read/restore. Keep the savepoint read/restore only for nested scopes.
- Effort: S

### DBR-15 Pool saturation is invisible
- Severity: medium   Category: performance
- Evidence: acquisitionMetrics.ts (a histogram filled only when a caller passes `acquisitionMetrics` to each `transaction` call); scopedDatabasePolicy.ts:75 (the RLS request transaction passes none); no metrics on plain `execute`; MySQL/SQLite reject metrics (rawMysql.ts:251-257, rawSqlite.ts:142-150); `createTransactionAcquisitionMetrics` is never created in bootstrap (only re-exported, public-api.ts:62-66).
- Proof: by reading the call sites above (`grep -rn createTransactionAcquisitionMetrics src packages/*/src` shows only the export).
- Impact: in production, the first sign of DBR-01/DBR-05 saturation is a latency spike with no metric for pool in-use/waiting/max or wait time.
- Simplest fix: let the pool own its metrics (wait histogram, in-use, waiting, max) for every acquisition on every driver, and register them in `/metrics` by default.
- Effort: S

### DBR-16 Production pool configuration gaps: PgBouncer, replicas, MySQL options, misleading names
- Severity: medium   Category: design gap
- Evidence: bindings.ts:106-112 (no `prepare` option, so Bun's named prepared statements cannot be turned off for PgBouncer or RDS Proxy in transaction mode; MySQL takes only `max`); driverPorts.ts:37-46 and sessionFactory.ts:104-108 (named connections only, no read/write split or replica routing); DATABASE-SESSIONS.md "Defaults follow the native adapters" (they are the framework's 10/30/3600 in postgresNative.ts:16-22, and the starter overrides `max` to 5); `connectionTimeout` reads as an acquisition timeout but is a connect timeout (DBR-01 proof).
- Proof: `preparedGrowth.ts`:
  ```
  after 3000 distinct statements: { stmts: 1024, bytes: "17326296" } (~17 MiB backend memory)   [IN-lists 1..100]
  (IN-lists 1..1000: ~78 MiB per backend)
  prepare:false option -> DATABASE_CONFIG_INVALID
  ```
- Impact: large deployments commonly need a connection pooler and read replicas. Neither is possible without forking the bindings. Each pooled backend keeps up to 1024 prepared plans (tens of MiB) because IN-lists compile to distinct SQL texts (queryWhere.ts:40).
- Simplest fix: accept `prepare: boolean`, MySQL `connectTimeout`/`idleTimeout`/`queueLimit`, and an optional `read` URL list with `db.reading()` (or `connection('primary', { read: true })`) selection that sticks to the primary inside transactions. Rename `connectionTimeout` → `connectTimeout`, fix the docs, and compile Postgres IN-lists as `= ANY($1)`.
- Effort: L

### DBR-17 One failed cleanup disables the MySQL pool (or the SQLite handle) until restart
- Severity: medium   Category: bug
- Evidence: rawMysql.ts:164, 171-173, 236-241, 277, 289-291 (`retainedCleanup` is set once and never cleared; every later acquire throws; `close()` rejects); rawSqlite.ts:65-74, 206-223 (`discard()` sets `quarantined = true` forever on the only handle).
- Proof: `mysqlRoundTrips.ts` (one `release()` throws once):
  ```
  execute with one failed release -> MySQL query cleanup acknowledgement failed.
  later execute #1..#3 -> MySQL pool has unresolved physical cleanup ownership.
  later checkout -> MySQL pool has unresolved physical cleanup ownership.
  close() -> release failed once
  ```
- Impact: a single transient socket error during cleanup turns into a total database outage for the process, which readiness does not detect (it probes only at start).
- Simplest fix: on an unacknowledged cleanup, destroy that connection and count it against `max`, without blocking the pool. Surface it in metrics and readiness. For SQLite, reopen the handle instead of quarantining permanently.
- Effort: S

### DBR-18 No large-table safety in migrations
- Severity: medium   Category: design gap
- Evidence: no `lock_timeout`/`statement_timeout` anywhere in migrations (`grep -rni "lock_timeout\|concurrently" src/core/database` finds only the metrics observation); the blueprint has no concurrent index or batched backfill helpers; migration statements run on a pool (databaseCommands.ts:138-144), so a `SET lock_timeout` is not guaranteed to reach the next statement's connection.
- Proof: by reading the files above.
- Impact: an `ALTER TABLE` or `CREATE INDEX` on a large hot table blocks writes (or waits behind a long transaction, then blocks everyone) with no time limit, and that becomes an outage during deploys.
- Simplest fix: run migrations on one reserved connection (DBR-07/12) with a default `SET lock_timeout = '5s'` and `statement_timeout` set per migration. Add `table.index(..., { concurrently: true })`, which requires `transaction: false`.
- Effort: M

### DBR-19 `migrate:status` hides applied migrations whose files are missing
- Severity: low   Category: bug
- Evidence: runner.ts:172-186 (status maps only the supplied migration list); rollback and fresh do detect it (runner.ts:56-70, 249-253).
- Proof: `migrations.ts`:
  ```
  3. status with an applied migration whose file is gone: [{"name":"0001_backfill","status":"up","batch":1}]
  ```
  (history also contains `0000_deleted_file`).
- Impact: status reports a clean state while history and code disagree. The problem surfaces later as a failed rollback.
- Simplest fix: append history rows with no definition as `status: 'missing'`, and make the CLI exit non-zero.
- Effort: S

### DBR-20 Connection loss before COMMIT is reported as an "unknown" outcome
- Severity: low   Category: bug
- Evidence: nativeTransactions.ts:210-217 (a failed `ROLLBACK` after a failed callback sets `data = 'unknown'` even though `COMMIT` was never sent); events/outbox/support.ts:62 (`unknown` is never retried).
- Proof: `backendKilled.ts` (backend terminated mid-transaction):
  ```
  transaction whose backend died: PersistenceError(DATABASE_TRANSACTION_UNKNOWN,unknown) -> AggregateError() -> ...
  next execute #1: [{"ok":1}]        (pool recovers)
  ```
- Impact: failover and idle-killer events look like possible commits, so callers that respect `data` (the outbox) give up instead of retrying.
- Simplest fix: if no `COMMIT`/`RELEASE` phase was attempted, report `rolled-back` (the server discards an open transaction when the session ends) and discard the connection.
- Effort: S

### DBR-21 SQLite: an open transaction blocks every query in the process, including reads
- Severity: low   Category: performance
- Evidence: rawSqlite.ts:101-124, 152-228 (one handle, one promise queue; a checkout holds the slot until release). DATABASE.md mentions only "write concurrency".
- Proof: `sqliteBlocking.ts`:
  ```
  unrelated read waited 1465ms behind the open transaction
  ```
- Impact: any await inside a transaction (an HTTP call, a slow job step) stalls the whole app. WAL mode is enabled but not used for concurrent readers.
- Simplest fix: open a second read-only handle for non-transactional reads (WAL allows it), or document the behaviour explicitly next to the transaction guidance.
- Effort: S

### DBR-22 The migration runner reads its dialect from ambient async context, not from its connection
- Severity: low   Category: SOLID
- Evidence: dialect.ts:6-17 (`@getstrata/sqlDialect` AsyncLocalStorage); runner.ts:72-88, 105, 222, 268, 294, 315; declaration.ts:31-35; schema.ts:59. `MigrationDatabase` (types.ts:1-4) carries no dialect.
- Proof: `ambientDialect.ts`:
  ```
  without runWithSqlDialect: SQL dialect context is required. Use runWithSqlDialect(driver, callback).
  pgsql dialect on a SQLite connection: near "(": syntax error
  ```
- Impact: hidden global state, and a mismatch produces cryptic SQL errors. Every caller must remember the wrapper (the documented example does).
- Simplest fix: add `readonly dialect: SqlDialect` to `MigrationDatabase` (a `DatabaseSession` already has it) and drop the ambient context for migrations. Breaking for custom runners.
- Effort: S

### DBR-23 SQLite/MySQL metrics observations spawn a Bun process each time
- Severity: low   Category: simplicity
- Evidence: isolatedReadOnlyObservation.ts:60-123 (`Bun.spawn` per observation, with a child-process message protocol); ownedReadOnlyObservation.ts:150-186; used by the failed-job and outbox metrics collectors (application.ts:489).
- Proof: `observeCost.ts`:
  ```
  observeReadOnly latency per call (ms): 11, 12, 17, 8, 10  vs in-process query: ~0.05ms
  ```
- Impact: 387 lines and a subprocess per scrape per collector, to run `SELECT count(*)` with a timeout.
- Simplest fix: MySQL: a dedicated connection with `max_execution_time`. SQLite: a separate read-only `Database` handle with `busy_timeout = 0` (WAL readers do not block). Delete the subprocess path.
- Effort: S

### DBR-24 `policy.run` throws synchronously instead of rejecting
- Severity: low   Category: bug
- Evidence: scopedDatabasePolicy.ts:28-73 (validation throws before the returned promise exists).
- Proof: `rlsPaths.ts` step C: `THROWN SYNCHRONOUSLY: Established tenant identity mismatch.` (a `.catch()` handler is skipped).
- Impact: callers that chain `.catch` or use `Promise.allSettled` see an uncaught exception instead (same class as OB-05).
- Simplest fix: wrap the body in `try { … } catch (e) { return Promise.reject(e) }`, as sessionFactory's `rejected()` does.
- Effort: S

### DBR-25 MySQL dialect parity: timestamps truncated to seconds, deprecated `VALUES()`
- Severity: low   Category: bug
- Evidence: sqlDialects.ts:105-107 (`toISOString().slice(0, 19)` drops milliseconds, while Postgres and SQLite keep them); sqlDialects.ts:96-98 (`CURRENT_TIMESTAMP` at second precision, unlike `epochMillisecondsExpression` at 99-101); sqlDialects.ts:131 (`VALUES(col)` is deprecated since MySQL 8.0.20).
- Proof: by reading.
- Impact: ordering and keyset ties, plus comparisons between framework-written and database-written times, behave differently on MySQL. Future MySQL versions will drop `VALUES()`.
- Simplest fix: emit `YYYY-MM-DD HH:MM:SS.mmm` with `DATETIME(3)` columns. Use the row alias form `INSERT … AS new ON DUPLICATE KEY UPDATE c = new.c`.
- Effort: S

---

## Checked and sound
- Rollback on a thrown callback, nested savepoint rollback with the parent continuing, a caught SQL failure forcing `DATABASE_TRANSACTION_ROLLBACK_ONLY`, and an abort mid-transaction rolling back: Postgres and SQLite (`txSemantics.ts`).
- No connection leak on error paths: 20 failing transactions in a row on a `max: 1` pool, then queries still succeed (`txSemantics.ts`). The Postgres pin is released when idle and closed (`close({timeout:0})`) when its state is unknown. The MySQL `execute` releases or destroys on every path (by reading rawMysql.ts:207-249).
- The pool recovers after a backend is terminated mid-transaction (`backendKilled.ts`).
- Postgres transaction checkout honours a request deadline or abort signal (`poolExhaustion.ts` case 4).
- Using the root session inside its own transaction is rejected (`DATABASE_TRANSACTION_SCOPE`), which prevents same-session self-deadlock (`outsideScope.ts`).
- Fail-closed RLS: unscoped queries as `strata_app` return no rows, and a tenant-id mismatch is rejected (`rlsPaths.ts` A, C). The framework's own scope sets GUCs with `is_local = true`.
- Readiness checks the live role's `rolsuper`/`rolbypassrls` (databaseReadiness.ts:26-37).
- Strict connection-config validation (bindings.ts:29-187). Savepoint names are unique per pin, and parent/sibling use is rejected while a child is active (nativeTransactions.ts:132-154).
- The Bun prepared-statement cache is bounded at 1024 per connection (`preparedGrowth.ts`). bun:sqlite statement caching stays bounded (12 MiB after 50k distinct statements, `sqliteStmtCache.ts`).
- Postgres starts and degrades cleanly when the database is down: fast `ERR_POSTGRES_CONNECTION_REFUSED`, wrapped in `PersistenceError` (`deadlineError.ts`).
- Not checked: a live MySQL server (fake driver only); a real HTTP stack under load (simulated through `createPersistenceInvocation`); the advisory lock acquired and released on different pooled connections (did not reproduce in 3 runs, so not reported).
