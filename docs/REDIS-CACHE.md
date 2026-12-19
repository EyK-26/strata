# Shared Redis cache

The Redis driver shares values and loader ownership across processes. Loaders must be read-only
or tolerate replay: cache fencing does not fence external side effects.
The driver needs Redis 8.12 or newer, Strata's minimum; boot refuses an older server.

## Redis Cluster and namespace lifetime

Strata uses a shared hash tag for all keys in one cache namespace. This lets
Redis scripts update entries, leases and invalidation state atomically within
one Cluster slot. Adding nodes cannot spread one hot namespace across slots.
Use stable, distinct namespaces for independently managed applications and
avoid embedding braces in namespace names.

Clearing a namespace writes one persistent generation key. A missing generation
can match entries created before the first clear. Expiring or deleting that
key while older entries or fills survive could make invalidated data visible.
Keep it for the namespace lifetime. When retiring a namespace, stop its users
and remove the whole namespace together.

## API

Use `dependencies.cache` in your route factory, including
`cache.tags(...names).remember(key, loader)`. Durations are milliseconds. Writes replace an
entry's tags; tagged reads return an existing value only if it carries every requested tag.
Reads never attach tags. Concurrent Redis callers requesting new tags restart ownership with
the union of tags. A union exceeding the entry limit loads uncached.

Every Redis loader, including an uncached bypass, receives an `AbortSignal` and shares local
capacity, deadline and close behavior. Pass the signal to cancellable work. Ignored cancellation
cannot publish a late value, but JavaScript itself cannot be forcibly terminated.

`await cache.tags(...names).flush()` and `cache.invalidateByPrefix(prefix)`
acknowledge generation invalidation. The underlying store implements `flushTags`
for custom adapters. Exact `invalidate` / `forget` retains its boolean result for a currently valid entry.

Prefix invalidation matches the exact key and its `prefix?…` variants. Tenant invalidation stays
within its partition; a global tag flush reaches global and tenant copies.

In a route factory, use `cachedJson(key, loader, tags?, request?)` from the module
route context. Include the query parameters that affect the response in `key`
and pass the incoming request for conditional response handling. Automatic model
write invalidation uses the model's table name as its default tag.

## Storage and expiration

Each entry, lease and tag/query-prefix generation has its own Redis string key. Reads use
`EVAL_RO`, perform no writes and need no keyspace enumeration. Tag invalidation changes only the
specified generations, prefix invalidation changes one, and global clear changes the namespace
generation. Work does not grow with the number of entries.

A missing, expired or evicted generation invalidates its dependent values and fills. Recreated
generations receive new tokens, so old payloads and loaders cannot become valid again. Generation
TTLs cover their dependent finite-TTL entries or pending fills. Flushing unknown tags allocates
no metadata. Reads do not renew metadata. One namespace generation key persists until operator
cleanup. Invalidated payloads remain until their own TTL reclaims them.

- Positive safe integer TTLs select the entry's physical TTL.
- Omitted TTL uses the configured default.
- Zero and negative TTLs remove an entry and fence its pending fill. On a remember miss the
  loader result is returned without retention.
- NaN, infinity, fractional and unsafe TTLs reject before loader execution or mutation.
- `forever` / `ttlMs: null` is subject to Redis eviction. Redis caps physical retention of these
  entries at `generationRetentionMs` (24 hours by default), avoiding abandoned payloads after
  invalidation. Array forever entries remain unexpired until invalidation or capacity eviction.

Redis has no entry-count ceiling, shared LRU or metadata-cardinality reset. Redis memory limits
and eviction policy control storage. `maxEntries` / `CACHE_MAX_ENTRIES` apply only to the array
driver. Redis `maxConcurrentLoads` limits local active loaders, including bypasses, rather than
stored values.

`size()` is an administrative, read-only scan counting valid entries. It requires `SCAN`,
takes work proportional to stored entries and is not an atomic snapshot under concurrent writes.
Ordinary reads, writes and invalidations never scan.

## Options and bounds

`RedisCacheStore` takes `(redisUrl, ttlMs, options?, namespace?)`.
`normalizeRedisCacheOptions` takes `(ttlMs, options?)`.

| Option                  | Default  |
| ----------------------- | -------- |
| `commandTimeoutMs`      | 5000     |
| `leaseMs`               | 10000    |
| `fillTimeoutMs`         | 30000    |
| `waitTimeoutMs`         | 35000    |
| `pollMs`                | 25       |
| `maxConcurrentLoads`    | 100      |
| `generationRetentionMs` | 86400000 |

All are positive safe integers. Lease duration is at least 30 ms, fill timeout covers the lease,
and generation retention covers fill timeout plus lease. Unknown options reject. The former
`metadataLimit`, `metadataTtlMs` and constructor entry-capacity argument are removed.

Entries/fills support 32 distinct tags. Tenant entries keep per-tenant and cross-tenant tags
plus a membership tag, allowing 15 application tags. Invalidations have no tag-count limit,
including global flush expansion. Values must be JSON serializable.

The application cache is tenant-scoped by default, inside and outside a tenant. There a key
may have at most 4064 UTF-8 bytes and a tag at most 992; the remaining 32 bytes of the
store's 4096-byte key and 1024-byte tag limits hold the scope prefix, so the same key or tag
is accepted in every scope. Reads, writes and invalidations check the same
limits and reject with a `RangeError` before Redis is called. A store created with
`tenantScoped: false` has the full 4096 and 1024 bytes. Identities also support at most 32
query separators.

Keys and tags must be well-formed Unicode: a string with a lone UTF-16 surrogate is rejected
with `Cache keys and tags must be well-formed Unicode (no lone surrogates).` on every driver.

One application namespace shares a Redis hash slot for atomic generation checks. This does not
qualify Redis Cluster throughput; measure representative payloads, tags and operation rates.

The fill renews its lease every third of `leaseMs`. A fill whose lease was taken, or not
renewed within `leaseMs`, is aborted and never publishes; the call then claims again under a
new owner within the same wait deadline, so it returns a value that a lease holder computed.
Loaders must therefore tolerate another execution.

If the loader completes before ownership loss is observed, Redis checks ownership and
invalidation generations again when publishing. A rejected publication leaves the cache
unchanged and returns that loader's value uncached, without running the completed loader
again. This differs from a fill aborted when a renewal reports lost ownership or the local
lease expires, which must claim again before returning a value. Cache fills do not fence
external loader effects.

Redis failures propagate without memory fallback. Command timeouts, transport failures,
Redis error replies and malformed replies retire the connection and abort local loaders. The failed command is not replayed; a later call
opens a new connection. Timed-out mutations may have applied before their reply was lost.
Explicit `close()` permanently closes the store and aborts loaders and waiters.

Normal-operation Redis ACLs need `EVAL`, `EVAL_RO`, `TYPE`, `GET`, `SET`, `EXISTS`, `PTTL`,
`PEXPIRE`, `DEL` and `TIME` in the namespace. `KEYS` and `SCAN` can stay denied unless
administrative `size()` is used. Read-only identities need `EVAL_RO`, `GET` and `TYPE`.

## Namespace cutover

The default format is `strata:cache:v5:`; environment-selected namespaces use
`APP_KEY_PREFIX:cache:v5:`. Old formats are neither read nor migrated. Drain old processes,
deploy writers and invalidators together, and expect a cold cache. Operators may remove only
the retired cache namespace during maintenance, preserving queues and other infrastructure.

## Committed writes

In applications built with `defineApp`, automatic model invalidation flushes
each affected workspace's tags after commit. This works in development
without a queue worker. If a flush fails, the framework logs the transport
codes and dispatches the same invalidation for recovery. Run `queue:work`
for Redis-backed recovery. A cache entry can remain stale until recovery
or expiration. If both attempts fail, the operation reports a post-commit
failure. Use the transactional outbox when cache recovery must survive
a process exit between database commit and dispatch.

A JSON response with `details.data` equal to `committed` and
`details.retryable` equal to `false` means the write succeeded. Do not
repeat the write. Refresh the resource and investigate failed observers.
A connection failure alone gives no such assurance.
