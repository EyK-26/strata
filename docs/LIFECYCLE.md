# Graceful lifecycle

The server, queue workers, the outbox worker and the scheduler shut down gracefully on
SIGINT and SIGTERM. The application owner performs shutdown in this order: stop admission,
drain admitted work, flush telemetry, close infrastructure. Repeated stop calls share
shutdown work.

Stopping closes root admission and cancels startup and unfinished execution initialization. Admitted requests and queue attempts can finish joined work and post-commit observers before resources close. Caller cancellation and execution deadlines apply to the original execution. Confirmed post-commit callbacks have their own budget, and the application's hard cleanup deadline still applies. Commands and other jobs retain producer-stop cancellation by default.

An entrypoint of your own starts the server with `serveApplication` from
`@getstrata/framework/application`, which installs the signal handlers:

```ts
import { bootApplication, serveApplication } from '@getstrata/framework/application';

import definition from '../src/app.ts';

await serveApplication(() => bootApplication(definition, { mode: 'http' }), {
	exitOnFailure: true,
});
```

Every boot mode starts in the same order. Services are created and opened first, then the
mode's transport is set up (the HTTP server, the queue worker or the outbox worker; a
command boot has none). The application turns ready, and `/ready` can report it ready, only
after that; `bootApplication` resolves then. On stop, the transport stops admitting work
before it closes.

The HTTP server stops admission before awaiting Bun's connection drain and tracks async handlers independently. A disconnected client can leave a business transaction running; that handler must complete before infrastructure closes. New framework dispatch is rejected with HTTP 503 during shutdown. A request that reaches the application while it is starting or stopping, including one admitted earlier that has yet to start its business invocation, is answered 503 with `Retry-After: 1` and the code `service_unavailable`, and can be sent again. Bun may reject connections before framework dispatch. Once no request, handler or WebSocket has been pending for two seconds, connections with no request pending are closed: one that never sent a byte, or one stopped before its headers were complete. Bun's drain would otherwise wait about ten seconds for each. A client stalled in the middle of a request body still counts as a pending request, so this rule leaves it to the deadline. A `direct` stream response, such as server-rendered React, is not counted as pending once its handler has finished, so a client still reading one when the period ends loses the rest of it. Streaming responses and WebSockets can keep connections alive; close application-owned sockets cooperatively in a stop hook or the deadline forces transport closure. Pass native request cancellation to operations that support it. A forced socket close cannot cancel arbitrary JavaScript work.

A `resourceService` joins shutdown with its `stop`, `drain`, `flush` and `close`, each
service before those it depends on. Application stop owns these phases and database
closure; do not close the application's database yourself. A failed drain prevents resource
closure. Flush failure is reported but remaining cleanup proceeds. Traces are
flushed in the flush phase. See [TRACING.md](TRACING.md).

The queue CLI stops reserving jobs and awaits the active handler and its acknowledgement before cleanup. The sync driver runs jobs inline and, before the queue closes, waits for admitted jobs and the child jobs they enqueue. It keeps nothing across restarts: use Redis for recoverable delivery. Redis jobs and SQL outbox deliveries remain at least once; effects require replay-safe handlers. On forced worker termination, unacknowledged Redis reservations remain eligible for recovery.

Redis worker `run()` loops retire a native connection rejected with `ERR_REDIS_CONNECTION_CLOSED`, wait 250ms and resume normal polling with a fresh connection. Streams consumer-group initialization is repeated idempotently; reservation/retry records remain authoritative. The failed Redis command is never automatically replayed: loss around an acknowledgement may repeat the handler after normal ownership expiry. Direct `processNext()` calls still report the error to their caller. ACL, authentication, protocol and other errors remain fatal rather than being silently retried. Explicit worker closure is terminal, including during backoff. This does not guarantee Redis data durability, successful effects during an outage or recovery of a synchronously blocked event loop.

The scheduler CLI and in-process cron stop admitting due tasks and await the current effect. Shutdown does not add distributed scheduler ownership. Scheduled effects must remain idempotent. Background work of your own declares `stop` and `drain` on its `resourceService`. Finish or safely interrupt admitted effects before closing the database.

Outbox shutdown stops claiming new deliveries. A successful listener's completion transaction can finish within the application shutdown budget if it already started and still holds the delivery lease when it locks the row. An interrupted delivery remains eligible for lease recovery.

### Boot failures

When boot fails, `queue:work`, `outbox:work` and `schedule:run` reject with the boot error itself, and the CLI prints its message and exits with code 1 (`--verbose` prints the stack). `strata start` runs `serveApplication(start, { exitOnFailure: true })`, so it prints the message, each collected message of an `AggregateError` on its own line, and exits with code 1. Without `exitOnFailure`, `serveApplication` rejects with the boot error. A boot failure is not reported as a failed shutdown step. When a signal arrives during boot and boot then fails, the signal's shutdown still fails and the process exits with code 1.

`queue:work`, `outbox:work` and `schedule:run` validate `SHUTDOWN_TIMEOUT_MS` at command entry. If a signal arrives during boot, the coordinator uses this budget. Once the application publishes its own budget, that value takes precedence at shutdown. The parent coordinator adds 250 ms to either budget so the child can report its result.

### Repeated and forced signals

The first SIGINT or SIGTERM starts the graceful shutdown. A signal that arrives within one second of it is the same request delivered again and changes nothing: one Ctrl-C reaches every process in the terminal's process group, `bun run` and `strata start` forward it to their child as well, and systemd's control-group stop and GNU `timeout` signal the whole group in the same way, so a process routinely receives one request two or three times within milliseconds. A signal at least one second after the first is a deliberate second request: the process exits with code 1 at once, and `strata start` or `strata dev` first kills its server with SIGKILL. To force a stuck shutdown from a terminal, press Ctrl-C again after a second.

### Supervision

`strata start` and `strata dev` set `STRATA_SUPERVISOR_PID` to their own process id in the server's environment. `serveApplication` reads it from the boot environment and checks every 250 ms that the server's parent is still that process. When the wrapper dies, even by SIGKILL, the server runs the same shutdown as on SIGTERM with the reason `SUPERVISOR_EXIT`: it stops admission, drains, flushes and closes, then exits. The shutdown deadline bounds it, so the server exits with code 1 when shutdown does not finish within `SHUTDOWN_TIMEOUT_MS`. A server already shutting down for a signal keeps draining when its parent dies.

A package runner supervises the command it starts in the same way. `bun run start`, `bun run queue:work` and `bun strata <command>` set `npm_command` and stay the command's parent, so `strata start`, `strata dev`, `queue:work`, `outbox:work` and `schedule:run` started by one watch that parent. When the runner is killed outright, `queue:work`, `outbox:work` and `schedule:run` shut down as on SIGTERM, and `strata start` or `strata dev` stops its server through SIGTERM and exits once the server has drained. A command started from a shell, by init or as a container entrypoint (`bun ./node_modules/.bin/strata start`, as the generated Dockerfile does) watches no parent and runs until it is signalled, so `nohup` keeps working.

`SHUTDOWN_TIMEOUT_MS` sets the shutdown budget (default 30000). Values must be integers from 1 through 2147483647 milliseconds, within the native timer range. At the deadline the shared AbortSignal is aborted and shutdown fails. Stop and drain failures also abort, skipping normal flush and close rather than closing infrastructure beneath live work. Flush and close failures are collected while remaining safe cleanup continues. JavaScript timers cannot interrupt a synchronously blocked event loop: configure an external supervisor kill deadline beyond the application's grace period.

`POST_COMMIT_TIMEOUT_MS` sets a separate cooperative budget for the callbacks of each confirmed commit. The default is 30000 ms and the range is 1 through 2147483647 ms. The budget starts after the transaction releases its connection and is shared by nested callbacks. Its expiry aborts the active observer signal and logs one `Post-commit observers exceeded their deadline.` warning through the application logger, while previously admitted work remains owned until it settles. The application shutdown budget still governs shutdown.

Bun's native connection semantics are documented in [Server.stop](https://bun.sh/reference/bun/Server/stop).

Scheduled handlers retain renewable ownership while draining; only lease loss aborts their context signal. See [SCHEDULER.md](SCHEDULER.md) for coordination and replay contracts.
