import { copyApplicationConfig } from '../config/configSnapshot';
import { runLeaseHeartbeat } from '../runtime/leaseHeartbeat';
import {
	createRedisCommandChannel,
	type RedisCommandChannel,
} from '../runtime/redisCommandChannel';
import { stringifyForStorage } from '../runtime/storedValues';

import { CacheLoader } from './cacheLoader';
import {
	assertWellFormed,
	CACHE_ENTRY_MAX_TAGS,
	CACHE_KEY_MAX_BYTES,
	entryTags,
	invalidationTags,
} from './entryTags';
import { resolveCacheTtl } from './expiration';
import { withCacheLock } from './lock';
import { CACHE_SCRIPT } from './redisCacheScript.ts';
import type { CacheStore, LockWork, Refresh } from './store';

type RedisCacheOptions = {
	commandTimeoutMs?: number;
	leaseMs?: number;
	fillTimeoutMs?: number;
	waitTimeoutMs?: number;
	pollMs?: number;
	generationRetentionMs?: number;
	maxConcurrentLoads?: number;
};

const DEFAULT_CACHE_NAMESPACE = 'strata:cache:v5:';

function validateCacheNamespace(namespace: unknown): asserts namespace is string {
	if (typeof namespace !== 'string' || namespace.length === 0) {
		throw new TypeError('Cache namespace must be a nonempty string.');
	}
}

function normalizeRedisCacheOptions(
	ttlMs: number | null,
	options: Readonly<RedisCacheOptions> = {},
): Readonly<Required<RedisCacheOptions>> {
	resolveCacheTtl(ttlMs, ttlMs);

	const copied = copyApplicationConfig(options);

	const resolved = {
		commandTimeoutMs: 5000,
		leaseMs: 10_000,
		fillTimeoutMs: 30_000,
		waitTimeoutMs: 35_000,
		pollMs: 25,
		generationRetentionMs: 86_400_000,
		maxConcurrentLoads: 100,
		...copied,
	};

	for (const key of Object.keys(copied)) {
		if (
			![
				'commandTimeoutMs',
				'leaseMs',
				'fillTimeoutMs',
				'waitTimeoutMs',
				'pollMs',
				'generationRetentionMs',
				'maxConcurrentLoads',
			].includes(key)
		) {
			throw new TypeError(`Unknown Redis cache option: ${key}.`);
		}
	}

	for (const [key, value] of Object.entries(resolved)) {
		if (!Number.isSafeInteger(value) || value < 1) {
			throw new RangeError(`${key} must be a positive safe integer.`);
		}
	}

	if (
		resolved.leaseMs < 30 ||
		resolved.fillTimeoutMs < resolved.leaseMs ||
		resolved.generationRetentionMs < resolved.fillTimeoutMs + resolved.leaseMs
	) {
		throw new RangeError('Invalid Redis cache lease, deadline or generation bounds.');
	}

	return Object.freeze(resolved);
}

// Entries, leases and generations share the application namespace slot.
type ScriptResult = {
	/** `bypass`: joining the running fill would exceed the entry tag limit; load uncached. */
	kind?: 'value' | 'missing' | 'owner' | 'wait' | 'bypass';
	payload?: string;
	owned?: boolean;
	removed?: number;
};

type ScriptExtra = {
	readonly tags?: Iterable<string>;
	readonly [field: string]: unknown;
};

function isScriptKind(value: unknown): value is NonNullable<ScriptResult['kind']> {
	return (
		value === 'value' ||
		value === 'missing' ||
		value === 'owner' ||
		value === 'wait' ||
		value === 'bypass'
	);
}

/** Narrows the cache script's JSON reply; anything off-contract fails the operation. */
function parseScriptResult(raw: unknown): ScriptResult {
	const parsed: unknown = JSON.parse(String(raw));

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('Invalid Redis cache script result.');
	}

	const kind = 'kind' in parsed ? parsed.kind : undefined;

	const payload = 'payload' in parsed ? parsed.payload : undefined;

	const owned = 'owned' in parsed ? parsed.owned : undefined;

	const removed = 'removed' in parsed ? parsed.removed : undefined;

	if (
		(kind !== undefined && !isScriptKind(kind)) ||
		(payload !== undefined && typeof payload !== 'string') ||
		(owned !== undefined && typeof owned !== 'boolean') ||
		(removed !== undefined && typeof removed !== 'number')
	) {
		throw new Error('Invalid Redis cache script result.');
	}

	return { kind, payload, owned, removed };
}

class RedisCacheStore implements CacheStore {
	private readonly channel: RedisCommandChannel;
	private readonly base: string;
	private readonly loads: CacheLoader;
	private readonly options: Readonly<Required<RedisCacheOptions>>;
	private closed = false;
	private readonly closing = new AbortController();

	constructor(
		redisUrl: string,
		private readonly ttlMs: number | null,
		options: RedisCacheOptions = {},
		namespace = DEFAULT_CACHE_NAMESPACE,
	) {
		if (typeof redisUrl !== 'string' || !redisUrl) {
			throw new TypeError('Redis cache requires an explicit URL.');
		}

		this.options = normalizeRedisCacheOptions(ttlMs, options);
		validateCacheNamespace(namespace);
		const slot = new Bun.CryptoHasher('sha256').update(namespace).digest('hex');

		this.base = `${namespace}{${slot}}:`;
		this.loads = new CacheLoader(this.options.maxConcurrentLoads, this.options.fillTimeoutMs);
		this.channel = createRedisCommandChannel({
			redisUrl,
			timeoutMs: this.options.commandTimeoutMs,
			deadlineError: () => new Error('Redis cache command deadline exceeded.'),
			closedError: () => new Error('Redis cache store is closed.'),
			// Running fills renew their leases over this connection; none outlives it.
			onRetire: (reason) => this.loads.abort(reason),
		});
	}

	lock<T>(key: string, leaseMs: number, work: LockWork<T>) {
		const lockScript = `
 if ARGV[1]=='claim' then
 return redis.call('SET',KEYS[1],ARGV[2],'NX','PX',ARGV[3]) and 1 or 0
 end
 if redis.call('GET',KEYS[1])~=ARGV[2] then return 0 end
 if ARGV[1]=='renew' then return redis.call('PEXPIRE',KEYS[1],ARGV[3]) end
 return redis.call('DEL',KEYS[1])`;

		return withCacheLock(
			(op, name, token, ms) =>
				this.channel.run(async (client) => {
					const id = new Bun.CryptoHasher('sha256').update(name).digest('hex');

					return (
						(await client.send('EVAL', [
							lockScript,
							'1',
							`${this.base}mutex:${id}`,
							op,
							token,
							String(ms),
						])) === 1
					);
				}),
			key,
			leaseMs,
			work,
		);
	}
	close(): void {
		this.closed = true;
		this.closing.abort(new Error('Redis cache store is closed.'));
		this.loads.close();
		this.channel.close();
	}

	async get<T>(key: string): Promise<T | undefined> {
		const result = await this.execute('get', key);

		return result.kind === 'value' ? (JSON.parse(result.payload ?? 'null') as T) : undefined;
	}

	async set<T>(key: string, value: T, ttlMs?: number | null, tags: string[] = []): Promise<void> {
		const resolved = resolveCacheTtl(ttlMs, this.ttlMs);

		await this.execute('set', key, {
			payload: resolved !== null && resolved <= 0 ? 'null' : this.serialize(value),
			ttlMs: resolved,
			tags,
		});
	}

	async getOrSet<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number | null,
	): Promise<T> {
		return this.getOrSetTagged(key, loader, [], ttlMs);
	}

	async getOrSetTagged<T>(
		key: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		tags: string[],
		ttlMs?: number | null,
		refresh?: Refresh<T>,
	): Promise<T> {
		let owner = crypto.randomUUID();

		const end = performance.now() + this.options.waitTimeoutMs;

		while (!this.closed) {
			const claim = await this.execute('claim', key, {
				staleMs: refresh?.staleMs,
				owner,
				tags,
				ttlMs: resolveCacheTtl(ttlMs, this.ttlMs),
			});

			if (claim.kind === 'value') {
				return JSON.parse(claim.payload ?? 'null') as T;
			}

			if (claim.kind === 'owner') {
				const pending = this.fill(key, owner, loader, ttlMs);

				if (refresh && claim.payload !== undefined) {
					refresh.schedule(
						pending.then((filled) => {
							if (!filled) {
								throw new Error('Cache refresh lost its lease.');
							}

							return filled.value;
						}),
					);

					return JSON.parse(claim.payload);
				}

				const filled = await pending;

				if (filled) {
					return filled.value;
				}

				// The fill lost its lease and was aborted. Claim again under a new owner, within
				// the same wait deadline: the next value comes from a fill that held its lease.
				owner = crypto.randomUUID();

				if (performance.now() >= end) {
					throw new Error('Redis cache fill wait deadline exceeded.');
				}

				continue;
			}

			if (claim.kind === 'bypass') {
				return this.loads.runLoader(loader);
			}

			if (performance.now() >= end) {
				throw new Error('Redis cache fill wait deadline exceeded.');
			}

			this.closing.signal.throwIfAborted();
			await new Promise<void>((resolve, reject) => {
				const abort = () => {
					this.closing.signal.removeEventListener('abort', abort);
					clearTimeout(timer);
					reject(this.closing.signal.reason);
				};

				const timer = setTimeout(
					() => {
						this.closing.signal.removeEventListener('abort', abort);
						resolve();
					},
					Math.min(this.options.pollMs, Math.max(1, end - performance.now())),
				);

				this.closing.signal.addEventListener('abort', abort, { once: true });
			});
		}

		throw new Error('Redis cache store is closed.');
	}

	async flushTags(tags: string[]): Promise<void> {
		await this.execute('tags', '', { tags });
	}
	async invalidate(key: string): Promise<boolean> {
		return ((await this.execute('invalidate', key)).removed ?? 0) > 0;
	}
	async invalidateByPrefix(prefix: string): Promise<void> {
		await this.execute('prefix', prefix);
	}
	async clear(): Promise<void> {
		await this.execute('clear', '');
	}
	/** Administrative enumeration; normal cache operations never scan Redis. */
	async size(): Promise<number> {
		let cursor = '0';

		let count = 0;

		const pattern = `${this.base.replace(/[\\*?[\]]/g, (character) => `\\${character}`)}e:*`;

		do {
			const page = await this.channel.run(async (client) => {
				const raw: unknown = await client.send('SCAN', [cursor, 'MATCH', pattern, 'COUNT', '100']);

				if (
					!Array.isArray(raw) ||
					raw.length !== 2 ||
					!Array.isArray(raw[1]) ||
					typeof raw[0] !== 'string' ||
					!raw[1].every((entry) => typeof entry === 'string')
				) {
					throw new Error('Invalid Redis cache scan result.');
				}

				return { cursor: raw[0], entries: raw[1].map(String) };
			});

			cursor = page.cursor;
			for (const entry of page.entries) {
				if ((await this.execute('get', '', { dataKey: entry })).kind === 'value') {
					count++;
				}
			}
		} while (cursor !== '0');

		return count;
	}

	/** The filled value, or undefined when the fill lost its lease (taken or not renewed in time). */
	private async fill<T>(
		key: string,
		owner: string,
		loader: (signal?: AbortSignal) => Promise<T>,
		ttlMs?: number | null,
	): Promise<{ readonly value: T } | undefined> {
		let leaseLost = false;

		try {
			const value = await this.loads.runLoader(loader, async (controller, load) => {
				let done = false;

				// A fill that no longer holds its lease stops: another process may be filling.
				const heartbeat = runLeaseHeartbeat({
					leaseMs: this.options.leaseMs,
					renew: async () => (await this.execute('renew', key, { owner })).owned === true,
					// A failed renewal needs nothing here: it failed inside the command channel, which
					// retired the connection and so already aborted this fill with the renewal's error.
					onLost: (loss) => {
						if (!done && loss.reason !== 'failed') {
							leaseLost = true;
							controller.abort(new Error(`Redis cache fill lease ${loss.reason}.`));
						}
					},
				});

				try {
					const value = await load();

					await heartbeat.stop();
					heartbeat.check();
					controller.signal.throwIfAborted();
					const resolved = resolveCacheTtl(ttlMs, this.ttlMs);

					await this.execute('publish', key, {
						owner,
						payload: resolved !== null && resolved <= 0 ? 'null' : this.serialize(value),
						ttlMs: resolved,
					});
					// Publication atomically checks ownership and generations. A completed loader
					// still returns its uncached result if that check rejects publication.

					return value;
				} finally {
					done = true;
					await heartbeat.stop();
				}
			});

			return { value };
		} catch (error) {
			if (leaseLost && !this.closed) {
				return undefined;
			}

			throw error;
		} finally {
			if (!this.closed) {
				await this.execute('release', key, { owner }).catch(() => {});
			}
		}
	}

	private serialize(value: unknown): string {
		const payload = stringifyForStorage(value, 'the cache');

		if (typeof payload !== 'string') {
			throw new TypeError('Redis cache values must be JSON serializable.');
		}

		return payload;
	}

	private async execute(op: string, key: string, extra: ScriptExtra = {}): Promise<ScriptResult> {
		if (this.closed) {
			throw new Error('Redis cache store is closed.');
		}

		if (Buffer.byteLength(key) > CACHE_KEY_MAX_BYTES) {
			throw new RangeError('Invalid Redis cache identity.');
		}

		assertWellFormed(key);

		const tags = op === 'tags' ? invalidationTags(extra.tags ?? []) : entryTags(extra.tags ?? []);

		const prefixes = [key];

		for (let i = 0; i < key.length; i++) {
			if (key[i] === '?') {
				prefixes.push(key.slice(0, i));
			}
		}

		if (prefixes.length > 33) {
			throw new RangeError('Redis cache identities support at most 32 query separators.');
		}

		const scopeKey = (kind: string, value: string) =>
			`${this.base}g:${kind}:${new Bun.CryptoHasher('sha256').update(value).digest('hex')}`;

		const scopes =
			op === 'tags'
				? tags.map((tag) => scopeKey('tag', tag))
				: op === 'prefix'
					? [scopeKey('prefix', key)]
					: [
							...tags.map((tag) => scopeKey('tag', tag)),
							...prefixes.map((prefix) => scopeKey('prefix', prefix)),
						];

		const identity = new Bun.CryptoHasher('sha256').update(key).digest('hex');

		const keys = [
			`${this.base}generation`,
			typeof extra.dataKey === 'string' ? extra.dataKey : `${this.base}e:${identity}`,
			`${this.base}l:${identity}`,
			...scopes,
		];

		const resolved = resolveCacheTtl(extra.ttlMs, this.ttlMs);

		const ttlMs = resolved === null ? this.options.generationRetentionMs : resolved;

		const args = [
			CACHE_SCRIPT,
			String(keys.length),
			...keys,
			JSON.stringify({
				op,
				key,
				owner: crypto.randomUUID(),
				...this.options,
				...extra,
				tags,
				scopes,
				maxTags: CACHE_ENTRY_MAX_TAGS,
				ttlMs,
			}),
		];

		// The reply is checked on the connection that carried it: an off-contract reply retires it.
		return this.channel.run(async (client) => {
			const result = parseScriptResult(await client.send(op === 'get' ? 'EVAL_RO' : 'EVAL', args));

			if (
				(op === 'get' && result.kind !== 'value' && result.kind !== 'missing') ||
				(op === 'claim' && !['value', 'owner', 'wait', 'bypass'].includes(result.kind ?? '')) ||
				(result.kind === 'value' && typeof result.payload !== 'string') ||
				(['renew', 'publish', 'release'].includes(op) && typeof result.owned !== 'boolean') ||
				(op === 'invalidate' && result.removed !== 0 && result.removed !== 1)
			) {
				throw new Error('Invalid Redis cache script result.');
			}

			return result;
		});
	}
}

export type { RedisCacheOptions };
export { DEFAULT_CACHE_NAMESPACE, normalizeRedisCacheOptions, validateCacheNamespace };
export default RedisCacheStore;
