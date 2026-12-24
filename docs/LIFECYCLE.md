# Graceful lifecycle

Generated HTTP, queue worker and scheduler entrypoints use `LifecycleCoordinator` from `@getstrata/core/lifecycle/gracefulShutdown`. A custom entrypoint gets this behaviour only by using the coordinator; the framework never replaces application-owned signal handlers.

The application owner performs shutdown in this order: stop admission, drain admitted work, flush telemetry, close infrastructure. Repeated application stop calls share shutdown work. The signal coordinator is a one-shot adapter around that owner; create another for another application lifetime. Its own callbacks run sequentially in registration order within each phase.

Stopping closes root admission and cancels startup and unfinished execution initialization. Admitted requests and queue attempts can finish joined work and post-commit observers before resources close. Caller cancellation and execution deadlines apply to the original execution. Confirmed post-commit callbacks have their own budget, and the application's hard cleanup deadline still applies. Commands and other jobs retain producer-stop cancellation by default.

```ts
import {
	installGracefulShutdownSignals,
	LifecycleCoordinator,
} from '@getstrata/core/lifecycle/gracefulShutdown';

import { createAppServer } from './createApp.ts';

// In the generated src/bootstrap directory: HTTP is declared before startup.
const app = await createAppServer();
const lifecycle = new LifecycleCoordinator();
lifecycle.register(
	'application',
	async ({ reason }) => {
		const result = await app.application.stop({ reason });
		if (!result.successful) throw new Error('Application shutdown is incomplete.');
	},
	'stop',
);
const uninstall = installGracefulShutdownSignals(undefined, lifecycle);
// In tests or embedding: await lifecycle.shutdown("MANUAL"); uninstall();
```

Every boot mode starts in the same order. Provider setup runs first: the definition's
providers, then those passed to the boot, then the context providers. Provider boot hooks
run next. Then the transports set up: those passed in `transports` first, then the mode's
own (the HTTP server, the queue worker or the outbox worker; a command boot has none). The
application turns ready, and `/ready` can report it ready, only after every transport has
set up; `bootstrapApp` resolves then. On stop, every transport stops admitting work before
any of them closes.

The generated `webServerResource` transport stops admission before awaiting Bun's connection drain and tracks async handlers independently. A disconnected client can leave a business transaction running; that handler must complete before infrastructure closes. New framework dispatch is rejected with HTTP 503 during shutdown. Bun may reject connections before framework dispatch. Once no request, handler or WebSocket has been pending for two seconds, connections with no request pending are closed: one that never sent a byte, or one stopped before its headers were complete. Bun's drain would otherwise wait about ten seconds for each. A client stalled in the middle of a request body still counts as a pending request, so this rule leaves it to the deadline. `server.idleConnectionGraceMs` in the options of `createAppServer`, or the `idleConnectionGraceMs` option of `createWebServer`, sets the period. A `direct` stream response, such as server-rendered React, is not counted as pending once its handler has finished, so a client still reading one when the period ends loses the rest of it: an application that serves such streams to slow clients raises the period or sets it to `false`, which leaves these connections to Bun's drain. Streaming responses and WebSockets can keep connections alive; close application-owned sockets cooperatively in a stop hook or the deadline forces transport closure. Pass native request cancellation to operations that support it. A forced socket close cannot cancel arbitrary JavaScript work.

Providers register `onCleanup(handler, "drain" | "flush" | "close")`; omitted phase means close. Each provider phase runs once in reverse resource acquisition order. Application stop owns these phases and database closure; do not separately call `context.dispose()` and manually close its database. A failed drain prevents resource closure. Flush failure is reported but remaining cleanup proceeds. Every `defineApp` boot creates an application-owned tracing runtime, which flushes in this phase and shuts down in close. Applications with an explicit custom telemetry runtime register its flush in the flush phase and shutdown in close. See [TRACING.md](TRACING.md).

The queue CLI stops reserving jobs and awaits the active handler and its acknowledgement before cleanup. Its application owns provider drain, flush and close phases. The sync driver runs jobs inline and, before its provider closes, waits for admitted jobs and the child jobs they enqueue. It keeps nothing across restarts: use Redis for recoverable delivery. Redis jobs and SQL outbox deliveries remain at least once; effects require replay-safe handlers. On forced worker termination, unacknowledged Redis reservations remain eligible for recovery.

Queue services request bounded drain through the optional third argument of their injected runner. `createPersistenceInvocation` forwards it to `application.run`. Custom runners should also forward that argument to preserve graceful drain.

Redis worker `run()` loops retire a native connection rejected with `ERR_REDIS_CONNECTION_CLOSED`, wait 250ms and resume normal polling with a fresh connection. Streams consumer-group initialization is repeated idempotently; reservation/retry records remain authoritative. The failed Redis command is never automatically replayed: loss around an acknowledgement may repeat the handler after normal ownership expiry. Direct `processNext()` calls still report the error to their caller. ACL, authentication, protocol and other errors remain fatal rather than being silently retried. Explicit worker closure is terminal, including during backoff. This does not guarantee Redis data durability, successful effects during an outage or recovery of a synchronously blocked event loop.

The scheduler CLI and in-process cron stop admitting due tasks and await the current effect. Shutdown does not add distributed scheduler ownership. Scheduled effects must remain idempotent. Custom outbox runners or other background work declare resource stop/drain hooks with the same application owner before startup. For a custom `SqlOutbox.work({ signal })` runner, own an AbortController, abort it in stop, and await the runner promise in drain; generated apps instead declare `createOutboxWorkerTransport` before startup. Finish or safely interrupt admitted effects before closing the database. Register producers' drains before consumers they can enqueue into.

Outbox shutdown stops claiming new deliveries. A successful listener's completion transaction can finish within the application shutdown budget if it already started and still holds the delivery lease when it locks the row. An interrupted delivery remains eligible for lease recovery. Custom outbox invocation adapters forward the optional third execution argument to enable bounded drain.

### Boot failures

When boot fails, `queue:work`, `outbox:work` and `schedule:run` reject with the boot error itself, and the CLI prints its message and exits with code 1 (`--verbose` prints the stack). The generated `src/bootstrap/server.ts` calls `serveApplication(start, { exitOnFailure: true })`, so `strata start` prints the message, each collected message of an `AggregateError` on its own line, and exits with code 1. Without `exitOnFailure`, `serveApplication` rejects with the boot error. A boot failure is not reported as a failed shutdown step. When a signal arrives during boot and boot then fails, the signal's shutdown still fails and the process exits with code 1. `lifecycle.register(name, handler, phase, { logFailure })` keeps a handler's failure in the shutdown result but out of the `[shutdown]` log for the shutdown reasons where `logFailure(reason)` returns false, so the caller of that shutdown reports it once.

`queue:work`, `outbox:work` and `schedule:run` validate `SHUTDOWN_TIMEOUT_MS` at command entry. If a signal arrives during boot, the coordinator uses this budget. Once the application publishes its own budget, that value takes precedence at shutdown. The parent coordinator adds 250 ms to either budget so the child can report its result.

### Repeated and forced signals

The first SIGINT or SIGTERM starts the graceful shutdown. A signal that arrives within one second of it (`REPEATED_SIGNAL_WINDOW_MS`) is the same request delivered again and changes nothing: one Ctrl-C reaches every process in the terminal's process group, `bun run` and `strata start` forward it to their child as well, and systemd's control-group stop and GNU `timeout` signal the whole group in the same way, so a process routinely receives one request two or three times within milliseconds. A signal at least one second after the first is a deliberate second request: the process exits with code 1 at once, and `strata start` or `strata dev` first kills its server with SIGKILL. To force a stuck shutdown from a terminal, press Ctrl-C again after a second. Pass `now` to `installGracefulShutdownSignals(signals, lifecycle, { now })` to time signals with another clock.

### Supervision

`strata start` and `strata dev` set `STRATA_SUPERVISOR_PID` to their own process id in the server's environment. `serveApplication` reads it from the boot environment and passes it to `installGracefulShutdownSignals(signals, lifecycle, { supervisorPid })`, which checks every 250 ms that the server's parent is still that process. When the wrapper dies, even by SIGKILL, the server runs the same shutdown as on SIGTERM with the reason `SUPERVISOR_EXIT`: it stops admission, drains, flushes and closes, then exits. The coordinator deadline bounds it, so the server exits with code 1 when shutdown does not finish within `SHUTDOWN_TIMEOUT_MS`. A server already shutting down for a signal keeps draining when its parent dies.

A package runner supervises the command it starts in the same way. `bun run start`, `bun run queue:work` and `bun strata <command>` set `npm_command` and stay the command's parent, so `strata start`, `strata dev`, `queue:work`, `outbox:work` and `schedule:run` started by one watch that parent (`resolveSupervisorPid(environment, process.ppid)`). When the runner is killed outright, `queue:work`, `outbox:work` and `schedule:run` shut down as on SIGTERM, and `strata start` or `strata dev` stops its server through SIGTERM and exits once the server has drained. A command started from a shell, by init or as a container entrypoint (`bun ./node_modules/.bin/strata start`, as the generated Dockerfile does) watches no parent and runs until it is signalled, so `nohup` keeps working.

For custom workers with a late `ownerTimeoutMs` callback, pass `timeoutMs` explicitly for boot. While the owner is unavailable, an omitted `timeoutMs` selects 30000 ms without reading the process environment. An injected lifecycle retains its own configuration.

`SHUTDOWN_TIMEOUT_MS` sets the signal coordinator budget (default 30000); a coordinator constructor `timeoutMs` overrides it. The application owner has its own `shutdownTimeoutMs` definition option; configure the owner and external signal/supervisor budgets together. Values must be integers from 1 through 2147483647 milliseconds, within the native timer range. At the deadline the shared AbortSignal is aborted, force hooks are invoked once and shutdown returns a failed result. Stop/drain failures also abort and force, skipping normal flush/close rather than closing infrastructure beneath live work. Flush/close failures are collected while remaining safe cleanup continues. Force callbacks must be prompt and observe the signal; the coordinator cannot await an uncooperative callback beyond its budget. JavaScript timers cannot interrupt a synchronously blocked event loop: configure an external supervisor kill deadline beyond the application's grace period.

`POST_COMMIT_TIMEOUT_MS` sets a separate cooperative budget for the callbacks of each confirmed commit. The default is 30000 ms and the range is 1 through 2147483647 ms. Programmatic application definitions use `postCommitTimeoutMs`. The budget starts after the transaction releases its connection and is shared by nested callbacks. Its expiry aborts the active observer signal and logs one `Post-commit observers exceeded their deadline.` warning through the application logger (the definition's `logger`, or `console.warn` for a bare `createApplication` without one), while previously admitted work remains owned until it settles. The application shutdown budget still governs shutdown.

Programmatic `lifecycle.shutdown()` returns `{ successful, timedOut, errors }` without exiting the process. `application.stop()` returns `{ successful, timedOut, snapshot }`; inspect the snapshot for retained resources and cleanup errors. Installed signal handlers exit 0 only after successful shutdown, otherwise 1. Installation returns an uninstall function. Every registration and shutdown targets an explicit `LifecycleCoordinator`; process-wide registration, shutdown and reset helpers have been removed. `installGracefulShutdownSignals(signals, lifecycle)` requires the owner and returns its uninstall function. Move admission and work hooks to explicit phases. CLI invocations own independent coordinators; inject `lifecycle` for programmatic control. Root `App.shutdown()` and `App.stop()` both stop the owned application.

Regression coverage includes connected and disconnected HTTP requests committing through restricted-role Postgres RLS, actual Redis reservation acknowledgement before closure, async child jobs, scheduler admission cancellation, provider phase ordering and failures, repeated signals, and a real process exceeding its hard deadline. Bun's native connection semantics are documented in [Server.stop](https://bun.sh/reference/bun/Server/stop).

Scheduled handlers retain renewable ownership while draining; only lease loss aborts their context signal. See [SCHEDULER.md](SCHEDULER.md) for coordination and replay contracts.
