import { defineEnvSchema, resolveEnv } from '../config/envSchema';
import { appKeyPrefix } from '../runtime/appKeyPrefix';

const DEFAULT_QUEUE_VISIBILITY_MS = 60000;

/** How long one dispatch may wait for Redis, matching the cache's command timeout. */
const DEFAULT_QUEUE_COMMAND_TIMEOUT_MS = 5000;

const MAX_QUEUE_CONCURRENCY = 256;

const QUEUE_DRIVERS = ['sync', 'redis'] as const;

const MAX_TIMER_MS = 2147483647;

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
	/** Omitted, one job runs at a time. */
	readonly concurrency?: number;
	readonly visibilityMs: number;
	readonly queueKeys: readonly [string, string, string];
	/**
	 * Bound on one dispatch's Redis calls and on each call of a worker and of the job lock;
	 * omitted means DEFAULT_QUEUE_COMMAND_TIMEOUT_MS.
	 */
	readonly commandTimeoutMs?: number;
}

type QueueRetryPolicy = Readonly<Pick<QueueConfig, 'maxAttempts' | 'backoffMs'>>;

type QueueEnvironment = Readonly<Record<string, string | undefined>>;

/** The queue settings of `env`, checked once here and passed on as they are. */
function resolveQueueConfig(env: QueueEnvironment): Readonly<QueueConfig> {
	const { QUEUE_DRIVER, QUEUE_MAX_ATTEMPTS, QUEUE_BACKOFF_MS } = queueEnvSchema;

	const values = resolveEnv({ QUEUE_DRIVER, QUEUE_MAX_ATTEMPTS, QUEUE_BACKOFF_MS }, env);

	return Object.freeze({
		driver: values.QUEUE_DRIVER,
		maxAttempts: values.QUEUE_MAX_ATTEMPTS,
		backoffMs: values.QUEUE_BACKOFF_MS,
	});
}

function resolveQueueRuntimeConfig(env: QueueEnvironment): QueueRuntimeConfig {
	const { QUEUE_CONCURRENCY, QUEUE_VISIBILITY_MS, QUEUE_COMMAND_TIMEOUT_MS } = queueEnvSchema;

	const values = resolveEnv(
		{ QUEUE_CONCURRENCY, QUEUE_VISIBILITY_MS, QUEUE_COMMAND_TIMEOUT_MS },
		env,
	);

	const prefix = appKeyPrefix(env);

	return Object.freeze({
		concurrency: values.QUEUE_CONCURRENCY,
		visibilityMs: values.QUEUE_VISIBILITY_MS,
		commandTimeoutMs: values.QUEUE_COMMAND_TIMEOUT_MS,
		queueKeys: Object.freeze([
			`${prefix}:queue:high`,
			`${prefix}:queue:default`,
			`${prefix}:queue:low`,
		] as const),
	});
}

// What a queue or worker uses that is built without settings. An application passes its own.
const DEFAULT_QUEUE_RETRY_POLICY = resolveQueueConfig({});

const DEFAULT_QUEUE_RUNTIME_CONFIG = resolveQueueRuntimeConfig({});

export type { QueueConfig, QueueRetryPolicy, QueueRuntimeConfig };
export {
	DEFAULT_QUEUE_COMMAND_TIMEOUT_MS,
	DEFAULT_QUEUE_RETRY_POLICY,
	DEFAULT_QUEUE_RUNTIME_CONFIG,
	DEFAULT_QUEUE_VISIBILITY_MS,
	MAX_TIMER_MS,
	queueEnvSchema,
	resolveQueueConfig,
	resolveQueueRuntimeConfig,
};
