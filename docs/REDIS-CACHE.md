# Shared Redis cache

The Redis driver coordinates cache fills and invalidation across application and worker processes. Commerce rules and database consistency remain in the application. Cache loaders must be read-only or tolerate replay: recovery can execute a loader again, and cache ownership does not fence external side effects.

## Public API

Use `createCacheStore` and `CacheRepository`, including `cache.tags(...names).remember(key, loader)`. Tagged remember binds tags **before** loading.

An entry's tags are the tags of the write that stored its value, on every driver:

- `put`, `forever` and the value a `remember` loads carry exactly the tags of that call. Tags of the value they replace do not carry over.
- A tagged `remember` is served only by a stored value that carries every tag it names, so flushing any of those tags evicts what it returned. Otherwise it loads, and the result replaces the entry. Reads never change an entry's tags.
- Concurrent `remember` calls for one key share one fill, which publishes with all of their tags. A caller whose tags would push that fill over the tag limit loads for itself and caches nothing.

Use the same tags for a logical key everywhere. A read with other tags refills the entry each time.

```ts
import { createCacheStore } from '@getstrata/core/cache/createCacheStore';
import { CacheRepository } from '@getstrata/core/cache/repository';

const cache = new CacheRepository(
	createCacheStore({
		driver: 'redis',
		redisUrl: process.env.REDIS_URL,
		ttlMs: 60_000,
		maxEntries: 1000,
		redis: { fillTimeoutMs: 30_000, metadataTtlMs: 60_000 },
	}),
);

await cache.tags('catalog').remember('catalog?category=12', async (signal) => {
	// Redis loaders receive an AbortSignal. Pass it to cancellable operations.
	return fetch(catalogUrl, { signal }).then((response) => response.json());
});
```

Existing no-argument loaders remain compatible. The array driver retains its existing process-local semantics and may omit the signal. Prefix invalidation continues to match the exact key and `prefix?…`; it is not arbitrary textual prefix matching. Tag flush returns the number of published entries removed, excluding pending fills.

## Expiration contract (array and Redis)

The repository and execution-scoped cache expose Laravel-style `put`, `forever`,
`remember`, `forget`, `flush` and `tags`. Durations remain explicit milliseconds.

```ts
await cache.put('stock:42', 12, 30_000);
await cache.forever('settings:currency', 'EUR');
await cache.tags('catalog').put('product:42', product, 30_000);
await cache.tags('settings').forever('settings:tax', taxSettings);
await cache.put('stock:42', 0, 0); // forget the existing entry
```

- A positive safe integer TTL expires after that many milliseconds.
- Zero or negative safe integer TTLs remove the existing entry and fence older
  pending fills. They do not store a replacement.
- `forever` stores without expiration; capacity eviction, `forget`, tag flush and
  cache flush still apply. It does not mean durable storage.
- Omitted TTL uses the configured default. Low-level store/configuration `null`
  explicitly means forever; application code should use the named method.
- NaN, Infinity, fractional and unsafe integer TTLs reject before mutation or
  loader execution, including when the key is already cached.
- `remember` returns an existing value regardless of a valid nonpositive TTL.
  On a miss it returns the callback result without retaining it for such TTLs.
- Tagged writes bind their tags atomically with publication, and all scoped
  methods participate in execution ownership and reject stale scopes.

Migration: replace Redis writes that used TTL `0` for persistence with `forever`.
Replace a default `ttlMs: 0` intended to mean forever with `ttlMs: null`.
Existing cached entries retain their original expiration until replaced or
invalidated. Custom `CacheStore` implementations must honor nullable TTLs and
atomically bind the optional tags argument to `set`.

## Consistency and bounds

One static Lua script atomically coordinates five explicitly supplied Redis keys in one hash slot. Entries, expiry and shared LRU order have at most `maxEntries` members; tags are embedded in entries instead of separate reverse-index sets. No application operation uses Redis `KEYS` or `SCAN`. Lua scans are limited to the configured entry and metadata cardinalities, but still block Redis during execution. Choose limits and measure operation latency with representative data; this is not a throughput qualification or Redis Cluster qualification.

A miss acquires a unique, renewable lease with a finite deadline. Tag and query-prefix generations are captured at acquisition. Exact invalidation, prefix invalidation, tag invalidation, clear and direct writes prevent older owners from publishing. Every renewal, release and publication checks ownership. A killed owner is recovered after lease expiry. An old caller may receive its loaded value after invalidation, but that value cannot repopulate shared storage. A waiter requesting an additional tag starts a new generation of the fill rather than inheriting work that predates that tag's invalidation.

Redis eviction of an individual index/container conservatively discards orphaned entries or coordination state instead of serving values without their expiry bookkeeping. Metadata has a shared cardinality limit and indexed expiry. Operations prune expired entries and metadata. Idle finite-TTL entry containers expire at their last entry's deadline; idle metadata containers expire independently. With mixed TTLs, expired fields are pruned on the next operation or when the last live entry expires, and cardinality remains bounded. Nonexpiring entries use an explicit forever marker. Metadata pressure conservatively discards coordination state, fencing pending fills and permitting replay; published entries remain usable.

All replicas sharing `APP_KEY_PREFIX` must use the same capacity and coordination options. The namespace is captured when the store is constructed. Supported bounds:

- `maxEntries`: 1–10,000; identities: at most 4096 UTF-8 bytes and 32 query separators.
- Tags: at most 32 distinct tags per entry/fill, each at most 1024 UTF-8 bytes. The array driver enforces the same limits. With tenant scoping, each application tag on a scoped entry also has a cross-partition alias (`scope:*:tag:`) and the entry carries a membership tag, so a scoped entry can hold 15 application tags. Scoped tags are prefixed with `tenant:<id>:tag:`. See [TENANCY.md](./TENANCY.md#tenant-scoped-cache).
- `metadataLimit`: 66–100,000 fields, default 4096.
- `leaseMs`: at least 30 milliseconds, default 10,000.
- `fillTimeoutMs`: at least `leaseMs`, default 30,000.
- `metadataTtlMs`: at least `fillTimeoutMs + leaseMs`, default 60,000.
- `waitTimeoutMs`: default 35,000; `pollMs`: default 25; `commandTimeoutMs`: default 5000. All durations are positive safe integers.

Values must be JSON serializable. Entry counts and coordination metadata are bounded; payload byte size is application-owned. Keep cached values small. Long loaders must cooperate with the AbortSignal: a deadline rejects the caller and fences publication but cannot terminate arbitrary JavaScript or undo its side effects. `close()` aborts active fills and closes the owned Redis client.

Redis failures propagate; there is no silent memory fallback. Wait and fill deadlines bound their respective phases, and each Redis command has a separate deadline. A command deadline closes the store and aborts other fills; recreate the store through application lifecycle recovery. A timed-out write or invalidation can have an uncertain outcome if Redis applied it before the response was lost. Retry idempotent invalidation after connectivity is restored. Do not assume a cache error rolls back business writes.

Redis ACLs need EVAL and the commands used by the script: TYPE, TIME, HGET, HSET, HDEL, HKEYS, HLEN, HINCRBY, ZADD, ZREM, ZCARD, ZRANGE, ZRANGEBYSCORE, ZREVRANGE, DEL, PEXPIRE and PERSIST. Key access can be restricted to the configured application namespace; KEYS and SCAN can remain denied.

## Upgrade from the legacy Redis driver

The current format uses `APP_KEY_PREFIX:cache:v4:{namespace-hash}:…` (7.0 moved from `v3` when application-wide entries got their own namespace; see [UPGRADING.md](./UPGRADING.md)). Legacy per-key values and tag sets are deliberately not read or migrated. This is a cold-cache change and the new bounds reject previously unbounded settings.

1. Stop and drain old HTTP and worker processes that read or invalidate this cache. Mixed old/new processes use independent invalidation namespaces and are unsafe for shared cached business data.
2. Deploy all cache writers and invalidators with the new driver and consistent options. Expect cold fills and account for database/provider load.
3. During maintenance, remove only the legacy `APP_KEY_PREFIX:cache:*` values/tag sets using an operator-controlled, bounded SCAN procedure, excluding `cache:v4:`. Never delete the whole application namespace: queues, outbox and other infrastructure are unrelated. This cleanup is outside application operations; no SQL migration is needed.
4. A rollback also requires draining new processes and clearing legacy cache entries before restarting old workers. Otherwise old permanent values can reappear.

Integration regressions use Redis 7.4 and Bun 1.4.2, including three actual Bun processes, lease renewal, killed and paused owners, ACLs denying keyspace enumeration, metadata pressure, idle expiration and unavailable Redis. They do not replace representative load tests or a production Redis failover exercise.

Transport failures and command deadlines retire the failed connection and abort active local fills. The operation still rejects; uncertain commands are never automatically replayed. A later operation lazily opens a fresh connection through the same store. Replies from retired connections and ignored loader cancellation cannot publish into a successor's cache lifecycle. Explicit `close()` remains permanent. This permits recovery after Redis becomes available again without replacing the application's cache singleton, while retaining bounded commands and shared ownership/generation fencing.

### Custom driver migration

`CacheStore.getOrSetTagged` is required. It must bind the tags before starting the
loader and prevent a fill invalidated during loading from being published as a current
entry. It returns a stored value only when that value carries every requested tag. Implement
the atomic operation in the driver. Tagged repositories reject drivers missing this
capability rather than silently weakening invalidation guarantees. `set` replaces an
entry's tags. `CacheStore` has no `attachTags`: tags are bound by the write that stores a
value, never added to it afterwards.
