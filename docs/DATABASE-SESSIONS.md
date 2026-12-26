# Transactions and SQL sessions

The application opens its database when it boots and closes it when it stops, after
admitted work has drained. Models run on the session of the current request, job or task.
`DB.transaction` runs a callback in one transaction, and model queries inside it follow that
transaction:

```ts
import { DB } from '@getstrata/framework/database';

await DB.transaction(async (tx) => {
	await tx.execute({ text: 'INSERT INTO purchases (id) VALUES ($1)', params: [1] });
	tx.afterCommit(async () => {
		console.log('Purchase committed');
	});
});
```

SQL text uses PostgreSQL placeholders (`$1`). The framework captures the statement text and
parameter array before dispatch.

## Scripts and commands

A script or command has no request to take a session from. Inside `withDatabase`, models and
`DB` use the application's session. A script gets it from the booted application, and runs with
`bun strata run scripts/count.ts`:

```ts
import { bootApplication } from '@getstrata/framework/application';

import app from '../src/app.ts';
import Note from '../src/models/Note.ts';

const boot = await bootApplication(app);
try {
	await boot.commandScope.withDatabase(async () => {
		console.log(await Note.query().count());
	});
} finally {
	await boot.application.stop({ reason: 'SCRIPT_DONE' });
}
```

A command receives `withDatabase` and `withWorkspace` in the argument of `run`. With row level
security, tenant rows are visible only inside `withWorkspace(id, ...)`, which is one
transaction. A command takes the id of one workspace:

```ts
import type { NamedCommand } from '@getstrata/framework/application';

import Note from '../models/Note.ts';

export default {
	name: 'notes:count',
	description: 'Count the notes of one workspace',
	arguments: [{ name: 'workspace', description: 'Workspace id' }],
	async run({ args, withWorkspace }) {
		await withWorkspace(args.workspace, async () => {
			console.log(await Note.query().count());
		});
	},
} satisfies NamedCommand;
```

For every active workspace, use `forEachWorkspace`, which a script has as
`boot.commandScope.forEachWorkspace`. It lists them over the operations connection
(`app.operations`), since the role the application runs as cannot, and runs `work` for one after
the other, each in its own transaction:

```ts
import type { NamedCommand } from '@getstrata/framework/application';

import Note from '../models/Note.ts';

export default {
	name: 'notes:count-all',
	description: 'Count the notes of every workspace',
	async run({ forEachWorkspace }) {
		await forEachWorkspace(async (_database, _accounts, workspaceId) => {
			console.log(workspaceId, await Note.query().count());
		});
	},
} satisfies NamedCommand;
```

It stops at the first workspace whose work fails, names it and rethrows the error. The workspaces
before it stay committed. Without row level security it runs once, for workspace `1`.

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
callbacks. Explicit transaction-control SQL is unsupported there. Run schema work in migrations. The session API is not a SQL parser or sandbox;
its disposition reports describe the framework's control protocol under this
statement contract.

Commit waits for admitted descendant operations and their pre-commit cleanup.
Execution and transaction capabilities reject use from the
wrong run or after their owning work closes. Ignoring a waiter does not detach
the underlying query or allow shutdown to close its connection early.

Cancellation stops new admission and [cancels the running statement](#statement-cancellation).
It does not roll back successful work merely because its caller's signal changed.

## Statement cancellation

When the signal of a request, job or task aborts, because a request is aborted or a deadline
passes, the framework asks the server to cancel the statement that is running,
pooled or in a transaction. The statement's transaction rolls back. `BEGIN`, `COMMIT`,
`ROLLBACK` and the statements of post-commit callbacks are left to finish.

Work that the signal stopped, whether a statement, a transaction or a wait for the pool,
rejects with `signal.reason` itself. A failure of the database's own that only coincides
with an abort is still reported as a `PersistenceError`.

When the server does not answer a cancel request by cancelling the statement, the request
may still be on its way. The framework then closes the connection instead of returning it to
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

Post-commit callbacks have their own time budget. The runtime logs a warning when
joined observer work exceeds `POST_COMMIT_TIMEOUT_MS` and waits for it to settle.

Persistence failures use `PersistenceError` from
`@getstrata/framework/errors`. Its `code` is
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

Pool capacity belongs to each process. The application reads these validated settings, in
seconds except for the connection count:

| Variable              | Default | Meaning                                                           |
| --------------------- | ------: | ----------------------------------------------------------------- |
| DB_POOL_MAX           |       5 | Maximum native pool connections per process.                      |
| DB_POOL_IDLE_TIMEOUT  |      30 | Native idle-connection retirement interval.                       |
| DB_POOL_MAX_LIFETIME  |    3600 | Native connection lifetime.                                       |
| DB_CONNECTION_TIMEOUT |      10 | Native connection-establishment deadline.                         |
| DATABASE_POOL_TIMEOUT |      10 | Framework acquisition deadline for transactions and ordinary SQL. |

The settings are integers; pool size and acquisition timeout must be positive. The other
durations accept zero and pass it through to Bun.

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

    await DB.transaction(async (tx) => {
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
