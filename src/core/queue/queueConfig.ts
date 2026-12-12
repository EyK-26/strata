import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

const DEFAULT_QUEUE_VISIBILITY_MS = 60000;

const QUEUE_DRIVERS = ['sync', 'async', 'redis'] as const;

const MAX_TIMER_MS = 2147483647;

/** Every queue variable the framework reads, with the defaults its readers apply. */
const queueEnvSchema = defineEnvSchema({
	QUEUE_DRIVER: { oneOf: QUEUE_DRIVERS, default: 'sync' },
	QUEUE_MAX_ATTEMPTS: { integer: true, minimum: 1, default: '3' },
	QUEUE_BACKOFF_MS: { integer: true, minimum: 0, maximum: MAX_TIMER_MS, default: '1000' },
	QUEUE_REDIS_TRANSPORT: { oneOf: ['lists', 'streams'], default: 'lists' },
	QUEUE_VISIBILITY_MS: {
		integer: true,
		minimum: 30,
		maximum: MAX_TIMER_MS,
		default: String(DEFAULT_QUEUE_VISIBILITY_MS),
	},
});

interface QueueConfig {
	readonly driver: 'sync' | 'async' | 'redis';
	readonly maxAttempts: number;
	readonly backoffMs: number;
}

interface QueueRuntimeConfig {
	readonly transport: 'lists' | 'streams';
	readonly visibilityMs: number;
	readonly queueKeys: readonly [string, string, string];
}

type QueueRetryPolicy = Readonly<Pick<QueueConfig, 'maxAttempts' | 'backoffMs'>>;

type QueueEnvironment = Readonly<Record<string, string | undefined>>;

function snapshotQueueRetryPolicy(policy: QueueRetryPolicy): QueueRetryPolicy {
	const { maxAttempts, backoffMs } = policy;

	if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
		throw new TypeError('QUEUE_MAX_ATTEMPTS must be a positive safe integer.');
	}

	if (!Number.isSafeInteger(backoffMs) || backoffMs < 0 || backoffMs > MAX_TIMER_MS) {
		throw new TypeError('QUEUE_BACKOFF_MS must be a non-negative integer within the timer range.');
	}

	return Object.freeze({ maxAttempts, backoffMs });
}

/** Configuration adapter. Capture the returned immutable policy during application assembly. */
function resolveQueueConfig(env: QueueEnvironment = process.env): Readonly<QueueConfig> {
	const { QUEUE_DRIVER, QUEUE_MAX_ATTEMPTS, QUEUE_BACKOFF_MS } = queueEnvSchema;

	const values = resolveEnv({ QUEUE_DRIVER, QUEUE_MAX_ATTEMPTS, QUEUE_BACKOFF_MS }, env);

	const policy = snapshotQueueRetryPolicy({
		maxAttempts: values.QUEUE_MAX_ATTEMPTS,
		backoffMs: values.QUEUE_BACKOFF_MS,
	});

	return Object.freeze({ driver: values.QUEUE_DRIVER, ...policy });
}

function resolveRedisQueueTransport(env: QueueEnvironment = process.env): 'lists' | 'streams' {
	const { QUEUE_REDIS_TRANSPORT } = queueEnvSchema;

	return resolveEnv({ QUEUE_REDIS_TRANSPORT }, env).QUEUE_REDIS_TRANSPORT;
}

function readQueueVisibilityMs(env: QueueEnvironment = process.env): number {
	const { QUEUE_VISIBILITY_MS } = queueEnvSchema;

	return resolveEnv({ QUEUE_VISIBILITY_MS }, env).QUEUE_VISIBILITY_MS;
}

/** Runtime check for JS callers; deliberately not a predicate so the declared tuple type is kept. */
function isDistinctPriorityKeys(keys: unknown): boolean {
	return (
		Array.isArray(keys) &&
		keys.length === 3 &&
		keys.every((key) => typeof key === 'string' && key.length > 0) &&
		new Set(keys).size === 3
	);
}

function snapshotQueueRuntimeConfig(config: QueueRuntimeConfig): QueueRuntimeConfig {
	if (
		(config.transport !== 'lists' && config.transport !== 'streams') ||
		typeof config.visibilityMs !== 'number'
	) {
		throw new TypeError('Queue runtime requires explicit transport and numeric visibility.');
	}

	if (!isDistinctPriorityKeys(config.queueKeys)) {
		throw new TypeError('Queue runtime requires three distinct nonempty priority keys.');
	}

	const queueKeys: QueueRuntimeConfig['queueKeys'] = Object.freeze([...config.queueKeys]);

	return Object.freeze({
		queueKeys,
		transport: resolveRedisQueueTransport({ QUEUE_REDIS_TRANSPORT: config.transport }),
		visibilityMs: readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: String(config.visibilityMs) }),
	});
}

function resolveQueueRuntimeConfig(env: QueueEnvironment = process.env): QueueRuntimeConfig {
	const prefix = env.APP_KEY_PREFIX?.trim() || 'strata';

	return snapshotQueueRuntimeConfig({
		transport: resolveRedisQueueTransport(env),
		visibilityMs: readQueueVisibilityMs(env),
		queueKeys: [`${prefix}:queue:high`, `${prefix}:queue:default`, `${prefix}:queue:low`],
	});
}

export type { QueueConfig, QueueRetryPolicy, QueueRuntimeConfig };
export {
	DEFAULT_QUEUE_VISIBILITY_MS,
	QUEUE_DRIVERS,
	queueEnvSchema,
	readQueueVisibilityMs,
	resolveQueueConfig,
	resolveQueueRuntimeConfig,
	resolveRedisQueueTransport,
	snapshotQueueRetryPolicy,
	snapshotQueueRuntimeConfig,
};
