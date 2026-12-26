# Cache

`services.cache` keeps values for a while. Set `CACHE_DRIVER=redis` with `REDIS_URL` to share it between processes; `array` keeps it in one process.

```ts
// src/commands/CacheDemo.ts
import type { NamedCommand } from '@getstrata/framework/application';

import { Product } from '../models/Product.ts';

export default {
	name: 'cache:demo',
	description: 'Cache a count',
	async run({ services, withDatabase }) {
		await withDatabase(async () => {
			const count = await services.cache
				.tags('products')
				.remember('products:count', () => Product.count(), 60_000);
			console.log(count);
		});
	},
} satisfies NamedCommand;
```

A write through the `Product` model flushes the tag `products` after the commit, so the next call reads the database again.

## Calls

Times are milliseconds. Values must be JSON.

| Call                                    | Does                                                                |
| --------------------------------------- | ------------------------------------------------------------------- |
| `get(key)`, `put(key, value, ttl?)`     | Read and write.                                                     |
| `remember(key, loader, ttl?)`           | Return the cached value or load it.                                 |
| `forever(key, value)`                   | No expiry. Redis may still evict it, and keeps it at most 24 hours. |
| `forget(key)`                           | Remove one key.                                                     |
| `tags("a", "b").put/remember/flush`     | Group entries and drop them together.                               |
| `invalidateByPrefix("report")`          | Drop `report` and `report?...`.                                     |
| `flush()`                               | Drop everything, only your workspace's when inside one.             |
| `lock(key, leaseMs, work)`              | Run `work` if nobody else holds the key.                            |
| `flexible(key, [fresh, stale], loader)` | Serve a stale value while one caller refreshes it.                  |

Without a TTL, `CACHE_TTL_MS` applies (one hour). A TTL of 0 removes the entry. `CACHE_MAX_ENTRIES` (100) limits the array driver only.

A `GET` route can cache its JSON answer with `cache: { tags: ["products"] }`, see [routing](routing.md).

## Locks and stale reads

```ts
// src/commands/ImportPrices.ts
import type { NamedCommand } from '@getstrata/framework/application';

export default {
	name: 'prices:import',
	description: 'Import prices once at a time',
	async run({ services }) {
		const result = await services.cache.lock(
			'price-import',
			30_000,
			async ({ signal, assertOwnership }) => {
				signal.throwIfAborted();
				await assertOwnership();
				return 'imported';
			},
		);
		console.log(result.acquired ? result.value : 'already running');

		const { value } = await services.cache.flexible('prices', [10_000, 60_000], async () => 42);
		console.log(value);
	},
} satisfies NamedCommand;
```

`lock` does not wait. The lease renews itself; use 30 ms or more, and much longer than you expect pauses to be. It can still expire, so make effects outside the database safe to repeat. The array driver locks one process only. Give Redis no key eviction.

## Workspaces

With [workspaces](workspaces.md) each workspace has its own entries and tags. A flush made outside a workspace reaches all of them.

## Limits

| Limit          | Value                                          |
| -------------- | ---------------------------------------------- |
| Redis          | 8.12 or newer.                                 |
| Key            | 4064 bytes.                                    |
| Tag            | 992 bytes.                                     |
| Tags per entry | 15 of yours (32 without workspace partitions). |
| Text           | No lone surrogates.                            |

A loader may run again, so it must not change anything. Redis errors reach the caller; there is no fallback to memory.

## What goes wrong

| Message                                                                 | Fix                                                |
| ----------------------------------------------------------------------- | -------------------------------------------------- |
| `Cache keys and tags must be well-formed Unicode (no lone surrogates).` | Clean the string.                                  |
| `RangeError` on a long key or tag                                       | Shorten it, for example with a hash.               |
| Stale data after a query `update` or `DB.table` write                   | Flush the tag yourself after the commit.           |
| `details.data` is `committed` in an error response                      | The write succeeded. Refresh and do not repeat it. |
