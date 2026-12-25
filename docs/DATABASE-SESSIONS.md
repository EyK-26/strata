# Application-owned SQL sessions

`createDatabaseBindings` declares one application resource per named connection.
Starting the application opens those resources; stopping it drains admitted work
before closing them. Configuration is copied and validated before native effects.
The bindings do not read environment variables.

```ts
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createApplication } from '@getstrata/core/runtime/application';

const app = createApplication({
	providers: [],
	services: createDatabaseBindings({
		default: 'primary',
		connections: {
			primary: { url: 'postgresql://app@localhost:5432/app' },
		},
	}),
});

await app.start();
try {
	await app.run(async (scope) => {
		const db = scope.resolve(DATABASE_SESSION_TOKEN);
		await db.execute({
			text: 'CREATE TABLE IF NOT EXISTS purchases (id INTEGER PRIMARY KEY)',
			params: [],
		});
		await db.transaction(async (tx) => {
			await tx.execute({ text: 'INSERT INTO purchases (id) VALUES ($1)', params: [1] });
			tx.afterCommit(async () => {
				await db.execute({ text: 'SELECT id FROM purchases', params: [] });
			});
		});
	});
} finally {
	await app.stop();
}
```

A connection is `{ url }` with a `postgres://` or `postgresql://` URL (there is no
`driver` key) and accepts a positive integer `max` pool size and nonnegative finite `idleTimeout`, `maxLifetime` and
`connectionTimeout` durations in seconds. Defaults follow the native adapters.
Select another configured connection with `db.connection(name)` before entering a
transaction. A transaction cannot switch pools.

`DatabaseSession`, `TransactionSession`, `SqlStatement`, connection options and
capability types are exported from `@getstrata/core/database/session`.
SQL text uses the selected driver's placeholders. The framework captures the
statement text and parameter array before dispatch; native bind-value codecs
retain their existing semantics. Dialect and capability descriptions are frozen.

## Explicit SQL compilation

Dialect-dependent helpers from `@getstrata/core/database/query` require a
`SqlDialect` as their first argument. Pass the executing session's `dialect`:

```ts
import { buildSelectQuery } from '@getstrata/core/database/query';

const statement = buildSelectQuery(db.dialect, notesTable, { where: { id: 42 } });
const rows = await db.execute(statement);
```

The compiler uses the supplied descriptor throughout nested conditions and relation queries;
it never selects a connection or reads an ambient dialect.
`parseQualifiedColumn` and `resolveSoftDeleteColumn` are independent of dialect.
Pass the dialect as the second argument to `assertSafeProjectionExpression` so it
validates the same identifier quoting the compiler uses. Table and
model queries use the dialect of their session. Compiling a query does not
acquire a connection or confer execution authority.

## Transaction work and outcomes

Each transaction owns one physical connection.
Nested `tx.transaction` calls use savepoints on that same connection. Parent and
sibling transaction methods reject while a child savepoint is active. A child
that rolls back completely can be caught while the healthy parent continues.

An actual SQL rejection marks its branch for rollback even when application code
catches or ignores the query promise. A normal callback failure is rethrown with
its original identity after confirmed rollback when no additional failure needs
reporting. Calling `tx.requestRollback()` explicitly requests rollback and preserves
the callback's result, including `undefined`, `false`, zero and an empty string.
Returning an error-shaped value does not request rollback.

Only SQL that preserves the framework-managed transaction belongs inside these
callbacks. Explicit transaction-control SQL is unsupported there. Run schema work through an execution
session outside a transaction. The session API is not a SQL parser or sandbox;
its disposition reports describe the framework's control protocol under this
statement contract.

Commit waits for admitted descendant operations and their pre-commit cleanup.
A captured outer command scope's `spawn` creates a sibling, so it cannot borrow a
transaction session. Execution and transaction capabilities reject use from the
wrong run or after their owning work closes. Ignoring a waiter does not detach
the underlying query or allow shutdown to close its connection early.

Cancellation stops new admission and [cancels the running statement](#statement-cancellation).
It does not roll back successful work merely because its caller's signal changed.
Explicit acquisition cancellation and metrics are available only when the selected
driver advertises those capabilities; the PostgreSQL driver advertises both. A custom
driver without them rejects those acquisition options before checkout.

## Statement cancellation

When the execution context's signal aborts, because a request is aborted or a deadline
passes, the PostgreSQL driver asks the server to cancel the statement that is running,
pooled or in a transaction. The statement's transaction rolls back. `BEGIN`, `COMMIT`,
`ROLLBACK` and the statements of post-commit callbacks are left to finish. That exemption
follows the callback's own execution: a nested `run` that is given the callback's `signal`
is cancelled when it aborts.

Work that the signal stopped, whether a statement, a transaction or a wait for the pool,
rejects with `signal.reason` itself. A failure of the database's own that only coincides
with an abort is still reported as a `PersistenceError`.

When the server does not answer a cancel request by cancelling the statement, the request
may still be on its way. The driver then closes the connection instead of returning it to
the pool, and a transaction on it rolls back instead of committing. A `statement_timeout`
that ends a statement just as its cancel request is sent reports the same code as an
answered request, so that connection stays pooled and the request could, in that rare case,
cancel a later statement on it.

PostgreSQL ignores a cancel request that arrives before it has started the statement,
and the request is sent once. An abort within about a millisecond of sending a statement
can therefore leave it running to completion, so keep the server-side budgets below.

## After commit and failures

`tx.afterCommit(work)` registers ordered work. Successful child savepoints promote
their callbacks; rollback discards them. The outer transaction invokes callbacks
only after confirmed commit and safe connection release. Each callback's actual
descendants finish before the next callback starts or the transaction promise
completes. An observer failure stops later observers and reports committed data;
it does not retry business work or claim rollback.

Inside a post-commit callback, the execution context exposes the observer’s own
`signal` and `deadlineAtMs`. Read the signal inside the callback, pass it to I/O,
and return promptly on cancellation. A captured command scope’s `signal` stays
with its own `acquire` and `spawn` operations. The runtime logs a warning when
joined observer work exceeds `POST_COMMIT_TIMEOUT_MS` and waits for it to settle.

Persistence failures use the canonical `PersistenceError` from
`@getstrata/core/database/errors`, also exported by the core root. Its `code` is
transport-neutral. Transaction failures can expose `data` as `not-started`,
`committed`, `rolled-back` or `unknown`, plus a tagged observation of the actual
callback result. Opaque `cause` and `result` fields are non-enumerable and preserve
payload identity. HTTP adapters alone choose response status and safe messages.

A missing COMMIT acknowledgement is uncertain even if a later ROLLBACK command
receives a reply: that rollback might have done nothing after a successful commit.
Safe connection disposal and known data disposition are separate facts. A cleanup
failure remains an execution failure even if the transaction waiter is caught;
the application retains ownership when safe release cannot be proved. There is
no automatic COMMIT retry or transaction replay.

## Pool admission and PostgreSQL deadlines

Pool capacity belongs to each configured connection in each process. The application
environment adapter resolveDatabaseOptions accepts these validated settings, in seconds
except for the connection count:

| Variable              | Default | Meaning                                                                |
| --------------------- | ------: | ---------------------------------------------------------------------- |
| DB_POOL_MAX           |       5 | Maximum native pool connections per configured connection and process. |
| DB_POOL_IDLE_TIMEOUT  |      30 | Native idle-connection retirement interval.                            |
| DB_POOL_MAX_LIFETIME  |    3600 | Native connection lifetime.                                            |
| DB_CONNECTION_TIMEOUT |      10 | Native connection-establishment deadline.                              |
| DATABASE_POOL_TIMEOUT |      10 | Framework acquisition deadline for transactions and ordinary SQL.      |

The environment adapter requires integer values; pool size and acquisition timeout must
be positive. Other durations accept zero and pass it through to Bun. Low-level connection
definitions accept poolTimeout in seconds, including fractional values from 0.001 to
2147483.647. Low-level native construction defaults to max: 10; the application
environment adapter explicitly supplies its documented default of 5. Set capacity
explicitly when mixing construction paths.

An acquisition timeout ends the caller's wait and prevents that attempt from admitting
SQL later. The framework still owns a native reservation that ignores cancellation:
a late arrival is released, or discarded during shutdown, and shutdown waits for its
cleanup acknowledgement. This deadline does not interrupt an executing query.
Connection establishment, pool admission and PostgreSQL statement execution are separate
budgets.

Set server-side query budgets with the database administrator or in an owned transaction.
Adapt the role and database names before applying these example defaults:

    ALTER ROLE strata_app IN DATABASE strata SET statement_timeout = '5s';
    ALTER ROLE strata_app IN DATABASE strata SET lock_timeout = '500ms';
    ALTER ROLE strata_app IN DATABASE strata SET idle_in_transaction_session_timeout = '30s';

Defaults apply to new backend sessions; recycle pools through their normal drain and
shutdown path. statement_timeout covers server statement execution, including lock
waits, rather than the client's pool queue. lock_timeout limits lock acquisition and is
usually shorter. idle_in_transaction_session_timeout terminates sessions left idle
inside a transaction. transaction_timeout limits a whole transaction; check your
provider's policy before setting it.

A transaction can set a more specific budget without leaving session state for another
borrower:

    await db.transaction(async (tx) => {
        await tx.execute({ text: "SET LOCAL statement_timeout = '2s'", params: [] });
        await tx.execute({ text: "SET LOCAL lock_timeout = '250ms'", params: [] });
        await tx.execute({
            text: 'UPDATE notes SET reviewed = TRUE WHERE id = $1',
            params: [id],
        });
    });

A server cancellation remains a real SQL failure. Let the transaction roll back; a caught
SQL error does not repair it. A timeout or connection loss around COMMIT is not proof of
rollback, and automatic replay can duplicate committed work.

## Pool observations

Every framework PostgreSQL pool observes ordinary SQL and transaction checkouts. Resolve
DATABASE_POOL_METRICS_TOKEN from the owning application's services when assembling
routes, then borrow that capability:

    import { createMetricsRoutes } from '@getstrata/bootstrap/metricsRoutes';
    import { DATABASE_POOL_METRICS_TOKEN } from '@getstrata/core/database/tokens';

    const routes = createMetricsRoutes({
        authorization: { production: true, token: metricsToken },
        databasePools: scope.resolve(DATABASE_POOL_METRICS_TOKEN),
    });

The same databasePools option is accepted by createMetricsRuntime. It does not own or
close pools. Scraping copies process-local counters; it never reserves a connection,
executes SQL, initializes another pool or resets counters.

Each series has the configured connection name, never an automatically derived URL,
query, user identifier or error message. Values are per application pool instance in the
current process:

- strata_database_pool_inflight: native reservations held until release or discard is
  acknowledged. An idle transaction still holds its slot; this is not a running-query count.
  A disposal without acknowledgement remains visible rather than being reported as free.
- strata_database_pool_waiting: admitted acquisitions whose caller is still waiting.
  This includes connection establishment as well as native pool queuing.
- strata_database_pool_native_unsettled: native reserve promises awaiting settlement,
  including abandoned requests when the native client ignores cancellation.
- strata_database_pool_acquisition_duration_seconds: cumulative checkout histogram,
  with fixed outcome labels acquired, failed, aborted, timed_out and closed.
  Duration ends when the framework acquisition settles, not when late cleanup finishes.

An acquired slot can subsequently execute failing SQL; that does not change its checkout
outcome. Existing opt-in transaction acquisition metrics remain separate and cover only
explicitly instrumented transactions. Raw createBunSqlPool calls outside the framework
wrapper are not included.

A sustained waiting count or rising acquisition duration indicates admission pressure.
Compare it with configured capacity, query latency, lock waits and worker concurrency
before increasing pool size. Sum the capacity of every named pool across web processes,
workers and other deployed processes; leave PostgreSQL capacity for operations, migrations
and administration. The wrapper does not invent physical server counts or a capacity ratio
for an externally supplied native pool. PostgreSQL and external poolers need their own
observations.

Custom pool adapters may omit the observation port. If a configured pool cannot be
observed, the collector reports strata_database_pool_collector_success 0 and omits pool
samples for that scrape; it does not fabricate zero utilization. Keep the metrics
endpoint authenticated when exposing operational data.
