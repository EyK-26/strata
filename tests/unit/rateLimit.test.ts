import { afterEach, describe, expect, test } from 'bun:test';

import { resolveHttpResponsePolicy } from '../../src/bootstrap/httpResponsePolicy';
import {
	LOCAL_LOGIN_RATE_LIMIT,
	PRODUCTION_LOGIN_RATE_LIMIT,
	resolveApiRateLimitPerMinute,
	resolveLoginRateLimit,
	resolveRegisterRateLimit,
} from '../../src/bootstrap/rateLimit';
import { restoreEnvVar } from '../helpers/restoreEnv';

describe('resolveLoginRateLimit', () => {
	const previousEnv = process.env.APP_ENV;

	const previousMax = process.env.LOGIN_RATE_LIMIT_PER_WINDOW;

	const previousWindow = process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS;

	const previousWindowMs = process.env.LOGIN_RATE_LIMIT_WINDOW_MS;

	afterEach(() => {
		restoreEnvVar('APP_ENV', previousEnv);
		restoreEnvVar('LOGIN_RATE_LIMIT_PER_WINDOW', previousMax);
		restoreEnvVar('LOGIN_RATE_LIMIT_WINDOW_SECONDS', previousWindow);
		restoreEnvVar('LOGIN_RATE_LIMIT_WINDOW_MS', previousWindowMs);
	});

	test('uses relaxed defaults in local env', () => {
		process.env.APP_ENV = 'local';
		delete process.env.LOGIN_RATE_LIMIT_PER_WINDOW;
		delete process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS;
		delete process.env.LOGIN_RATE_LIMIT_WINDOW_MS;

		expect(resolveLoginRateLimit(process.env)).toEqual(LOCAL_LOGIN_RATE_LIMIT);
	});

	test('uses strict defaults outside local env', () => {
		process.env.APP_ENV = 'production';
		delete process.env.LOGIN_RATE_LIMIT_PER_WINDOW;
		delete process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS;
		delete process.env.LOGIN_RATE_LIMIT_WINDOW_MS;

		expect(resolveLoginRateLimit(process.env)).toEqual(PRODUCTION_LOGIN_RATE_LIMIT);
	});

	test('follows the production predicate, not APP_ENV alone', () => {
		const defaults = {
			LOGIN_RATE_LIMIT_PER_WINDOW: undefined,
			LOGIN_RATE_LIMIT_WINDOW_SECONDS: undefined,
			LOGIN_RATE_LIMIT_WINDOW_MS: undefined,
		};

		expect(resolveLoginRateLimit({ ...defaults, NODE_ENV: 'production' })).toEqual(
			PRODUCTION_LOGIN_RATE_LIMIT,
		);
		expect(resolveLoginRateLimit({ ...defaults })).toEqual(PRODUCTION_LOGIN_RATE_LIMIT);
		expect(resolveLoginRateLimit({ ...defaults, APP_ENV: 'test' })).toEqual(LOCAL_LOGIN_RATE_LIMIT);
		expect(resolveRegisterRateLimit({ NODE_ENV: 'production' }).maxAttempts).toBe(10);
		expect(resolveRegisterRateLimit({ APP_ENV: 'development' }).maxAttempts).toBe(100);
	});

	test('allows explicit overrides', () => {
		process.env.APP_ENV = 'local';
		process.env.LOGIN_RATE_LIMIT_PER_WINDOW = '7';
		process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS = '120';

		expect(resolveLoginRateLimit(process.env)).toEqual({
			maxAttempts: 7,
			decaySeconds: 120,
		});
	});

	test('accepts deprecated LOGIN_RATE_LIMIT_WINDOW_MS as an alias', () => {
		process.env.APP_ENV = 'local';
		delete process.env.LOGIN_RATE_LIMIT_PER_WINDOW;
		delete process.env.LOGIN_RATE_LIMIT_WINDOW_SECONDS;
		process.env.LOGIN_RATE_LIMIT_WINDOW_MS = '45000';

		expect(resolveLoginRateLimit(process.env)).toEqual({
			maxAttempts: LOCAL_LOGIN_RATE_LIMIT.maxAttempts,
			decaySeconds: 45,
		});
	});
});

describe('malformed rate-limit variables', () => {
	test('stop startup instead of falling back to a default', () => {
		for (const [name, value] of [
			['LOGIN_RATE_LIMIT_PER_WINDOW', '5O'],
			['LOGIN_RATE_LIMIT_WINDOW_SECONDS', '1.5'],
			['LOGIN_RATE_LIMIT_WINDOW_MS', '-1'],
			['REGISTER_RATE_LIMIT_PER_WINDOW', '0'],
		] as const) {
			expect(() => resolveLoginRateLimit({ APP_ENV: 'local', [name]: value })).toThrow(
				`${name}=${JSON.stringify(value)}: expected an integer >= 1`,
			);
			expect(() => resolveRegisterRateLimit({ APP_ENV: 'local', [name]: value })).toThrow(
				`${name}=${JSON.stringify(value)}: expected an integer >= 1`,
			);
		}
	});

	test('registration takes its own window, seconds before milliseconds', () => {
		expect(
			resolveRegisterRateLimit({
				APP_ENV: 'local',
				REGISTER_RATE_LIMIT_PER_WINDOW: '3',
				REGISTER_RATE_LIMIT_WINDOW_SECONDS: '30',
				REGISTER_RATE_LIMIT_WINDOW_MS: '90000',
			}),
		).toEqual({ maxAttempts: 3, decaySeconds: 30 });
		expect(
			resolveRegisterRateLimit({ APP_ENV: 'local', REGISTER_RATE_LIMIT_WINDOW_MS: '500' }),
		).toEqual({ maxAttempts: 100, decaySeconds: 1 });
	});

	test('the API limit defaults to 120 a minute', () => {
		expect(resolveApiRateLimitPerMinute({})).toBe(120);
		expect(resolveApiRateLimitPerMinute({ RATE_LIMIT_PER_MINUTE: '30' })).toBe(30);
		expect(() => resolveApiRateLimitPerMinute({ RATE_LIMIT_PER_MINUTE: '12O' })).toThrow(
			'RATE_LIMIT_PER_MINUTE="12O": expected an integer >= 1',
		);
	});
});

describe('resolveHttpResponsePolicy login and registration limits', () => {
	test('an unset APP_ENV gets production limits; only a development APP_ENV relaxes them', () => {
		for (const source of [{}, { NODE_ENV: 'production' }, { APP_ENV: 'staging' }]) {
			const policy = resolveHttpResponsePolicy(source);

			expect(policy.loginRateLimit).toEqual(PRODUCTION_LOGIN_RATE_LIMIT);
			expect(policy.registerRateLimit).toEqual(resolveRegisterRateLimit(source));
			expect(policy.registerRateLimit).not.toEqual(resolveRegisterRateLimit({ APP_ENV: 'local' }));
		}

		expect(resolveHttpResponsePolicy({ APP_ENV: 'local' }).loginRateLimit).toEqual(
			LOCAL_LOGIN_RATE_LIMIT,
		);
	});
});
