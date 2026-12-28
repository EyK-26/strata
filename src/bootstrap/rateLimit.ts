import { defineEnvSchema, resolveEnv } from '#core/config/envSchema';
import { isProductionEnv } from '#core/runtime/appEnv';

interface LoginRateLimitConfig {
	maxAttempts: number;
	decaySeconds: number;
}

const LOCAL_LOGIN_RATE_LIMIT: LoginRateLimitConfig = {
	maxAttempts: 100,
	decaySeconds: 60,
};

const PRODUCTION_LOGIN_RATE_LIMIT: LoginRateLimitConfig = {
	maxAttempts: 5,
	decaySeconds: 900,
};

interface RateLimitEnvironment {
	readonly [key: string]: string | undefined;
	APP_ENV?: string;
	LOGIN_RATE_LIMIT_PER_WINDOW?: string;
	LOGIN_RATE_LIMIT_WINDOW_SECONDS?: string;
	REGISTER_RATE_LIMIT_PER_WINDOW?: string;
	REGISTER_RATE_LIMIT_WINDOW_SECONDS?: string;
}

const positive = { integer: true, minimum: 1 } as const;

/** A throttle window is timed, and a timer holds 24 days at most. */
const windowSeconds = { ...positive, maximum: 2_147_483 } as const;

/** Every rate-limit variable the framework reads. Unset login and registration limits
 * take the environment's defaults. */
const rateLimitEnvSchema = defineEnvSchema({
	RATE_LIMIT_PER_MINUTE: { ...positive, default: '120' },
	THROTTLE_MAX_BUCKETS: { ...positive, maximum: 1_000_000, default: '10000' },
	LOGIN_RATE_LIMIT_PER_WINDOW: positive,
	LOGIN_RATE_LIMIT_WINDOW_SECONDS: windowSeconds,
	REGISTER_RATE_LIMIT_PER_WINDOW: positive,
	REGISTER_RATE_LIMIT_WINDOW_SECONDS: windowSeconds,
});

function resolveLoginRateLimit(env: RateLimitEnvironment = {}): LoginRateLimitConfig {
	const defaults = isProductionEnv(env) ? PRODUCTION_LOGIN_RATE_LIMIT : LOCAL_LOGIN_RATE_LIMIT;

	const values = resolveEnv(rateLimitEnvSchema, env);

	return {
		maxAttempts: values.LOGIN_RATE_LIMIT_PER_WINDOW ?? defaults.maxAttempts,
		decaySeconds: values.LOGIN_RATE_LIMIT_WINDOW_SECONDS ?? defaults.decaySeconds,
	};
}

function resolveRegisterRateLimit(env: RateLimitEnvironment = {}): LoginRateLimitConfig {
	const defaults = isProductionEnv(env)
		? { maxAttempts: 10, decaySeconds: 60 }
		: { maxAttempts: 100, decaySeconds: 60 };

	const values = resolveEnv(rateLimitEnvSchema, env);

	return {
		maxAttempts: values.REGISTER_RATE_LIMIT_PER_WINDOW ?? defaults.maxAttempts,
		decaySeconds: values.REGISTER_RATE_LIMIT_WINDOW_SECONDS ?? defaults.decaySeconds,
	};
}

/** Requests per minute for the API throttle. */
function resolveApiRateLimitPerMinute(env: RateLimitEnvironment = {}): number {
	return resolveEnv(rateLimitEnvSchema, env).RATE_LIMIT_PER_MINUTE;
}

export type { LoginRateLimitConfig };
export {
	LOCAL_LOGIN_RATE_LIMIT,
	PRODUCTION_LOGIN_RATE_LIMIT,
	rateLimitEnvSchema,
	resolveApiRateLimitPerMinute,
	resolveLoginRateLimit,
	resolveRegisterRateLimit,
};
