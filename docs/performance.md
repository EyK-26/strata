# Performance

Measure your own application on hardware like production. Strata gives no throughput promise: your queries, your database and your machine decide it.

## Measure a route

1. Run with production-like settings and data: `LOG_LEVEL=error` and a high `RATE_LIMIT_PER_MINUTE` (the default limit would stop a load test).
2. Load the route with a tool such as `oha` or `k6`, from another machine or core.
3. Watch `/metrics` for latency, and the CPU of the server and PostgreSQL.
4. Run several times, change one thing at a time, and compare medians.

Time startup and migrations apart from requests.

## Count queries

```ts
// tests/integration/Queries.test.ts
import { expect, test } from 'bun:test';

import { DB } from '@getstrata/framework/database';
import { useApplication } from '@getstrata/framework/testing';

import { Product } from '../../src/models/Product.ts';

const app = useApplication();

test('listing products costs one query', async () => {
	await app.run(async () => {
		const products = await DB.expectsDatabaseQueryCount(1, () => Product.all());
		expect(products).toEqual([]);
	});
});
```

`DB.detectNPlusOne(work)` fails when one `SELECT` repeats, and `DB.withQueryMetrics` counts statements. Tests use the test database, see [testing](testing.md). `Product.query().explain({ analyze: true })` shows PostgreSQL's plan.

## Common fixes

| Symptom                        | Try                                                                |
| ------------------------------ | ------------------------------------------------------------------ |
| Many queries per request       | `with(...)` and `withCount(...)`, see [relations](relations.md).   |
| Slow filter or sort            | An index, see [migrations](migrations.md).                         |
| Deep pages are slow            | `keysetPaginate` instead of `paginate`, see [queries](queries.md). |
| Repeated reads                 | [Cache](cache.md) or route caching.                                |
| Slow request work such as mail | A [job](jobs.md).                                                  |
| `ETag` rereads                 | `etag` on the route, see [routing](routing.md).                    |

## Capacity

| Setting                                   | Default         | Note                                                                                                                                                                                            |
| ----------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB_POOL_MAX`                             | 5               | Per process. All processes together must stay below PostgreSQL's limit.                                                                                                                         |
| `DATABASE_POOL_TIMEOUT`                   | 3 seconds       | How long a request waits for a connection, opening one included; then it answers 503. Opening goes on for up to `DB_CONNECTION_TIMEOUT` (10 seconds), and a later request gets that connection. |
| `QUEUE_CONCURRENCY`, `OUTBOX_CONCURRENCY` | 1               | Keep `DB_POOL_MAX` above it.                                                                                                                                                                    |
| `CACHE_DRIVER`, `QUEUE_DRIVER`            | `array`, `sync` | Use `redis` for more than one process.                                                                                                                                                          |
| `RATE_LIMIT_PER_MINUTE`                   | 120             | Per caller, method and route.                                                                                                                                                                   |

More server processes use more cores and connections. Password hashing costs CPU on purpose, so sign-in is slower than other routes.

## What goes wrong

| Message                       | Fix                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status 429 in a load test     | Raise `RATE_LIMIT_PER_MINUTE`.                                                                                                                                                                          |
| Status 503 with `Retry-After` | The throttle store or Redis is unreachable, too many clients are tracked, or no database connection was available in time: raise `DB_POOL_MAX`, shorten transactions, or check that PostgreSQL answers. |
