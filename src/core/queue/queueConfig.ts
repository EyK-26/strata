import { defineEnvSchema, resolveEnv } from '../config/envSchema';

const DEFAULT_QUEUE_VISIBILITY_MS = 60000;

/** How long one dispatch may wait for Redis, matching the cache's command timeout. */
const DEFAULT_QUEUE_COMMAND_TIMEOUT_MS = 5000;

const MAX_QUEUE_CONCURRENCY = 256;

const QUEUE_DRIVERS = ['sync', 'redis'] as const;

const MAX_TIMER_MS = 2147483647;

const MAX_STREAM_RETRY_DELAY_MS = Math.floor(Number.MAX_SAFE_INTEGER / 2);

/** Every queue variable the framework reads, with the defaults its readers apply. */
const queueEnvSchema = defineEnvSchema({
	QUEUE_DRIVER: { oneOf: QUEUE_DRIVERS, default: 'sync' },
	QUEUE_CONCURRENCY: { integer: true, minimum: 1, maximum: MAX_QUEUE_CONCURRENCY, default: '1' },
	QUEUE_MAX_ATTEMPTS: { integer: true, minimum: 1, default: '3' },
	QUEUE_BACKOFF_MS: { integer: true, minimum: 0, maximum: MAX_TIMER_MS, default: '1000' },
	QUEUE_VISIBILITY_MS: {
		integer: true,
		minimum: 30,
		maximum: MAX_TIMER_MS,
		default: String(DEFAULT_QUEUE_VISIBILITY_MS),
	},
	QUEUE_COMMAND_TIMEOUT_MS: {
		integer: true,
		minimum: 1,
		maximum: MAX_TIMER_MS,
		default: String(DEFAULT_QUEUE_COMMAND_TIMEOUT_MS),
	},
	/** Opt-in `/metrics` listener of `queue:work`; 0 picks a free port. Unset: no listener. */
	QUEUE_METRICS_PORT: { integer: true, minimum: 0, maximum: 65535 },
});

interface QueueConfig {
	readonly driver: (typeof QUEUE_DRIVERS)[number];
	readonly maxAttempts: number;
	readonly backoffMs: number;
}

interface QueueRuntimeConfig {
	/** Omitted programmatic settings retain sequential execution. */
	readonly concurrency?: number;
	readonly visibilityMs: number;
	readonly queueKeys: readonly [string, string, string];
	/**
	 * Bound on one dispatch's Redis calls and on each call of a worker; omitted means
	 * DEFAULT_QUEUE_COMMAND_TIMEOUT_MS.
	 */
	readonly commandTimeoutMs?: number;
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
function resolveQueueConfig(env: QueueEnvironment): Readonly<QueueConfig> {
	const { QUEUE_DRIVER, QUEUE_MAX_ATTEMPTS, QUEUE_BACKOFF_MS } = queueEnvSchema;

	const values = resolveEnv({ QUEUE_DRIVER, QUEUE_MAX_ATTEMPTS, QUEUE_BACKOFF_MS }, env);

	const policy = snapshotQueueRetryPolicy({
		maxAttempts: values.QUEUE_MAX_ATTEMPTS,
		backoffMs: values.QUEUE_BACKOFF_MS,
	});

	return Object.freeze({ driver: values.QUEUE_DRIVER, ...policy });
}

function snapshotQueueConcurrency(concurrency: number): number {
	if (
		!Number.isSafeInteger(concurrency) ||
		concurrency < 1 ||
		concurrency > MAX_QUEUE_CONCURRENCY
	) {
		throw new TypeError(
			`Queue concurrency must be an integer between 1 and ${MAX_QUEUE_CONCURRENCY}.`,
		);
	}

	return concurrency;
}

function readQueueConcurrency(env: QueueEnvironment): number {
	const { QUEUE_CONCURRENCY } = queueEnvSchema;

	return resolveEnv({ QUEUE_CONCURRENCY }, env).QUEUE_CONCURRENCY;
}

function readQueueCommandTimeoutMs(env: QueueEnvironment): number {
	const { QUEUE_COMMAND_TIMEOUT_MS } = queueEnvSchema;

	return resolveEnv({ QUEUE_COMMAND_TIMEOUT_MS }, env).QUEUE_COMMAND_TIMEOUT_MS;
}

function readQueueVisibilityMs(env: QueueEnvironment): number {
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
	if (typeof config.visibilityMs !== 'number') {
		throw new TypeError('Queue runtime requires numeric visibility.');
	}

	if (!isDistinctPriorityKeys(config.queueKeys)) {
		throw new TypeError('Queue runtime requires three distinct nonempty priority keys.');
	}

	const queueKeys: QueueRuntimeConfig['queueKeys'] = Object.freeze([...config.queueKeys]);

	if (config.commandTimeoutMs !== undefined && typeof config.commandTimeoutMs !== 'number') {
		throw new TypeError('Queue runtime requires a numeric command timeout.');
	}

	return Object.freeze({
		concurrency: snapshotQueueConcurrency(
			config.concurrency === undefined ? 1 : config.concurrency,
		),
		queueKeys,
		visibilityMs: readQueueVisibilityMs({ QUEUE_VISIBILITY_MS: String(config.visibilityMs) }),
		commandTimeoutMs: readQueueCommandTimeoutMs({
			QUEUE_COMMAND_TIMEOUT_MS:
				config.commandTimeoutMs === undefined ? undefined : String(config.commandTimeoutMs),
		}),
	});
}

function resolveQueueRuntimeConfig(env: QueueEnvironment): QueueRuntimeConfig {
	const prefix = env.APP_KEY_PREFIX?.trim() || 'strata';

	return snapshotQueueRuntimeConfig({
		concurrency: readQueueConcurrency(env),
		visibilityMs: readQueueVisibilityMs(env),
		queueKeys: [`${prefix}:queue:high`, `${prefix}:queue:default`, `${prefix}:queue:low`],
		commandTimeoutMs: readQueueCommandTimeoutMs(env),
	});
}

// Standalone queue constructors use deterministic defaults. Application boundaries resolve
// environment-backed policy and runtime once and pass them to the owning queue.
const DEFAULT_QUEUE_RETRY_POLICY = snapshotQueueRetryPolicy(resolveQueueConfig({}));

const DEFAULT_QUEUE_RUNTIME_CONFIG = resolveQueueRuntimeConfig({});

export type { QueueConfig, QueueRetryPolicy, QueueRuntimeConfig };
export {
	DEFAULT_QUEUE_COMMAND_TIMEOUT_MS,
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_RUNTIME_CONFIG,
	DEFAULT_QUEUE_VISIBILITY_MS,
	MAX_QUEUE_CONCURRENCY,
	MAX_STREAM_RETRY_DELAY_MS,
	queueEnvSchema,
	readQueueCommandTimeoutMs,
	readQueueConcurrency,
	readQueueVisibilityMs,
	resolveQueueConfig,
	resolveQueueRuntimeConfig,
	snapshotQueueConcurrency,
	snapshotQueueRetryPolicy,
	snapshotQueueRuntimeConfig,
};
