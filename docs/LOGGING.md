# Application logging

Boot resolves `LOG_LEVEL` from its captured environment. The default is `info`; supported
levels are `debug`, `info`, `warn` and `error`. Messages below that level are discarded
before context serialization. Changing the process environment after boot does not change
an application's logger.

```ts
import { appLogger } from '@getstrata/core/logging/logger';

appLogger.info('Invoice completed', { count: 1 });
appLogger.error('Invoice operation failed', { error });
```

Inside framework HTTP handlers, application persistence invocations, scheduled tasks and
queue/outbox workers, `appLogger` forwards to that application's logger. Separate applications
keep separate filters and buffers. Outside an installed application logging scope it uses a
synchronous console fallback. Direct application execution consumers can inject
`CORE_LOGGER_TOKEN` from `@getstrata/core/contracts/serviceTokens`, or install an explicitly
owned logger with `runWithLogger(logger, work)`. The logger context carries diagnostics only;
it grants no application or database authority.

Each JSON line includes its level, channel, message and timestamp. Available correlation
fields are `requestId`, `traceId`, `spanId`, `tenantId` and `route`. The route is the
matched template, such as `/invoices/:id`, never the client's raw path or query string.
These fields are written after caller context and cannot be overwritten by it. Request logs
include method, response status and duration, without client addresses, user agents, account
details, headers or bodies. Correlation fields absent from the active scope are omitted.

Pass actual Error objects as `{ error }`. Production output includes a safe name/code and
redacts error messages, stacks and non-Error causes. Development includes bounded error
messages and stacks, with common URL credentials, bearer/basic credentials and secret
assignments removed. Arbitrary development exception text can still contain application data;
keep development logs private. Nested secret/token/password/cookie/credential, payload,
header, email and address fields are redacted. Accessors and `toJSON` are never executed;
opaque objects, circular graphs, long strings and deep/large contexts are bounded. Each
serialized entry is at most 16 KiB. Choose constant messages and explicitly safe context;
key-based redaction cannot recognize every application-specific secret.

An unhandled request error that answers 500 is logged as the original error with its cause
chain. A database failure therefore shows the framework code (`DATABASE_OPERATION_FAILED`,
`DATABASE_UNIQUE_CONSTRAINT`, ...) and, on its PostgreSQL cause, the driver code and
`sqlState` in every environment. Development adds the server message, stacks and the
`constraint`, `table` and `column` names. The row detail (`Key (email)=(...)`) is never
logged. The response body stays generic.

## Buffer ownership and backpressure

Boot owns one bounded buffer, drains admitted work before flushing it, and closes it with the
application. Its default sink awaits Bun stdout/stderr writes: errors go to stderr and other
levels go to stdout. When the reader of that pipe has gone, the line is discarded and is not
a failure, so shutdown still succeeds. CLI progress and command results remain ordinary
console output.

Defaults are 256 pending entries, 256 KiB including line separators, and a 1-second deadline
for each flush or sink-close attempt. In-flight writes count toward both limits. Only one
write reaches the sink at a time; when full, the newest entry is dropped, including error
entries. Logging never blocks request/job admission on a full buffer. This is diagnostic
output, not durable audit storage.

```ts
export default defineApplication({
	name: 'shop',
	logging: {
		maxEntries: 512,
		maxBytes: 524_288,
		flushTimeoutMs: 1000,
		sink: applicationSink,
		closeSink: true,
	},
});
```

`LOG_LEVEL` in the environment of a boot selects the level.

A sink implements `write(line, level): void | Promise<void>`, with optional `flush()` and
`close()`. Resolve a write only after accepting the complete line; asynchronous completion
provides backpressure. External sink closure requires `closeSink: true`; otherwise the caller
retains that lifetime. The application still flushes its own buffer and calls the sink's flush.
A deadline or output failure is reported through application teardown rather than hanging
shutdown. An uncooperative external write cannot be cancelled by a generic sink interface;
provide an owned close operation that releases blocked writes.

For direct use, `BufferedLogSink` exposes `snapshot()`: pending entry/byte counts, written,
dropped, failed and closed state. `flush()` and `close()` are bounded; close is idempotent.
A standalone `Logger` accepts `{ level, sink, errorDetails }` and exposes `failedWrites`
for synchronous or asynchronous sink failures. A buffered logger's output failures belong
to its buffer's snapshot. Closing the buffer stops admission; subsequent lines are counted
as dropped. Applications that construct loggers/buffers directly must attach their flush
and close to their own application resource lifecycle.
