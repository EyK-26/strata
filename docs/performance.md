# Performance

Measure your application on production-like hardware.

## Measure a route

1. Use production-like settings and data: `LOG_LEVEL=error` and a high `RATE_LIMIT_PER_MINUTE`. Time startup and migrations apart.
2. Load the route from another machine or core, with `oha` or `k6`.
3. Watch latency in `/metrics`, and the CPU of server and PostgreSQL.
4. Run several times, change one thing at a time, compare medians.

## Count queries

```ts
// tests/integration/Queries.test.ts
import { test } from 'bun:test';

import { DB } from '@getstrata/framework/database';
import { useApplication } from '@getstrata/framework/testing';

import { Product } from '../../src/models/Product.ts';

const app = useApplication();

test('listing products costs one query', async () => {
	await app.run(async () => {
		await DB.expectsDatabaseQueryCount(1, () => Product.all());
	});
});
```

`DB.detectNPlusOne(work)` fails when one `SELECT` repeats. `DB.withQueryMetrics` counts statements. `Product.query().explain({ analyze: true })` shows the plan.

## Common fixes

| Symptom                  | Try                                                   |
| ------------------------ | ----------------------------------------------------- |
| Many queries per request | [`with(...)` and `withCount(...)`](relations.md).     |
| Slow filter or sort      | An [index](migrations.md).                            |
| Deep pages are slow      | [`keysetPaginate`](queries.md) instead of `paginate`. |
| Repeated reads           | [Cache](cache.md) or route caching.                   |
| Slow work such as mail   | A [job](jobs.md).                                     |
| `ETag` rereads           | `etag` on the [route](routing.md).                    |

## Capacity

| Setting                                   | Default         | Note                                                                                                                                                                    |
| ----------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB_POOL_MAX`                             | 5               | Per process. With workspaces the operations login adds up to 5 in a server, and as many again in workers and commands. All together must stay below PostgreSQL's limit. |
| `DATABASE_POOL_TIMEOUT`                   | 3 seconds       | A request without a connection by then answers 503. Opening one goes on for up to `DB_CONNECTION_TIMEOUT` (10 seconds), for later requests.                             |
| `QUEUE_CONCURRENCY`, `OUTBOX_CONCURRENCY` | 1               | Keep `DB_POOL_MAX` above it.                                                                                                                                            |
| Requests at once                          | `DB_POOL_MAX`   | With workspaces each holds a connection until its handler ends: with 100 ms handlers, 5 serve 50 a second.                                                              |
| Uploads at once                           | No limit        | Each holds [its body](storage.md) in memory. Limit them at the proxy.                                                                                                   |
| `CACHE_DRIVER`, `QUEUE_DRIVER`            | `array`, `sync` | `redis` for several processes.                                                                                                                                          |
| `RATE_LIMIT_PER_MINUTE`                   | 120             | Per caller, method and route.                                                                                                                                           |

More processes use more cores. Password hashing makes sign-in slow on purpose.

## What goes wrong

| Message                       | Fix                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status 429 in a load test     | Raise `RATE_LIMIT_PER_MINUTE`.                                                                                                                                            |
| Status 503 with `Retry-After` | The throttle store is unreachable or tracks too many clients, or no database connection was free in time: raise `DB_POOL_MAX`, shorten transactions, or check PostgreSQL. |
