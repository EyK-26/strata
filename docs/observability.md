# Observability

## Logs

The application writes one JSON object per line. Levels `error` go to stderr, the rest to stdout. `LOG_LEVEL` is `debug`, `info` (default), `warn` or `error`.

```ts
// src/commands/LogDemo.ts
import type { NamedCommand } from '@getstrata/framework/application';

export default {
	name: 'log:demo',
	description: 'Write log lines',
	async run({ services }) {
		services.logger.info('invoice completed', { count: 1 });
		services.logger.error('invoice failed', { error: new Error('boom') });
	},
} satisfies NamedCommand;
```

Lines carry `requestId`, `traceId`, `spanId`, `workspaceId` and `route` when known. Request lines hold method, status and duration, never headers, bodies or addresses. Fields that look like secrets, payloads or email addresses are redacted, but that works on key names only: do not put secrets in messages. Pass errors as `{ error }`. `services.logger` hides their messages and stacks in production. A request answering 500 logs the original error. In development that line carries the same hint as the error page, such as the `bun strata migrate` to run when the schema is behind.

`logging` in `defineApplication` takes `maxEntries` (256), `maxBytes` (256 KiB), `flushTimeoutMs` (1000), and your own `sink` (`write(line, level)`, optional `flush` and `close`; add `closeSink: true` to have it closed). A full buffer drops new lines, errors too: raise the limits, or speed up a slow sink. Logs are not an [audit](audit.md) trail.

## Metrics

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

export default defineApplication({ name: 'shop', metrics: true });
```

`GET /metrics` then serves Prometheus text with `http_requests_total` and `http_request_duration_ms`. Set `METRICS_TOKEN` and send `Authorization: Bearer <token>`. Without the token, development is open and production refuses every scrape. A refused scrape gets 404. Counts are per process.

To add queue and outbox numbers, give `metrics` options instead of `true`:

```ts
// src/app.ts
import { defineApplication } from '@getstrata/framework/application';

const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

export default defineApplication({
	name: 'shop',
	metrics: {
		queue: { redisUrl, timeoutMs: 1000 },
		outbox: { sampleLimit: 500, timeoutMs: 1000 },
		failedJobs: { sampleLimit: 500, timeoutMs: 1000 },
	},
});
```

| Metric                                   | Meaning                                          |
| ---------------------------------------- | ------------------------------------------------ |
| `strata_queue_jobs{priority,state}`      | Ready, in flight, retrying, quarantined.         |
| `strata_queue_unfinished_jobs{priority}` | Not yet finished.                                |
| `strata_outbox_deliveries_sample{state}` | Deliveries waiting or failed.                    |
| `strata_queue_failed_jobs_sample`        | Rows in `failed_job`.                            |
| `..._collector_success`                  | 0 when that data could not be read. Alert on it. |

A value with `capped` set to 1 is a lower bound. Queue and table numbers are shared: take `max` over your copies, not the sum. The outbox metrics need the outbox tables; on PostgreSQL the failed-job metrics need a `failed_job` table without row-level security.

Two Prometheus alert rules to start from:

```yaml
- alert: NotReady
  expr: increase(http_requests_total{path="/ready",status="503"}[5m]) > 0
  for: 2m
- alert: ServerErrors
  expr: sum(increase(http_requests_total{status=~"5.."}[5m])) > 10
  for: 5m
```

`queue:work` serves `/metrics` only with `QUEUE_METRICS_PORT`, on `127.0.0.1` unless `QUEUE_METRICS_HOST` says otherwise. Production then requires `METRICS_TOKEN`, and a refused scrape gets 401.

## Traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to your collector (Strata adds `/v1/traces`), or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the full URL. Each request gets a span, named after the route pattern. Database, queue and outbound calls get none; add your own with OpenTelemetry's `trace.getSpan(context.active())`.

| Setting                      | Default                         |
| ---------------------------- | ------------------------------- |
| `OTEL_SERVICE_NAME`          | `<APP_KEY_PREFIX>-api`          |
| `OTEL_EXPORTER_OTLP_HEADERS` | none; for collector credentials |
| `OTEL_TRACES_SAMPLER`        | `parentbased_traceidratio`      |
| `OTEL_TRACES_SAMPLER_ARG`    | 1                               |
| `OTEL_SDK_DISABLED`          | `false`                         |

An incoming `traceparent` continues the trace. Responses carry `x-trace-id` and `x-span-id`. Without an endpoint nothing is sent, and only a request loads OpenTelemetry.
