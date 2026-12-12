import { describe, expect, test } from 'bun:test';

import { effectiveAppEnv, envFlagEnabled, isProductionEnv } from '@getstrata/core/runtime/appEnv';

describe('isProductionEnv', () => {
	test('treats APP_ENV=production and NODE_ENV=production as production', () => {
		expect(isProductionEnv({ APP_ENV: 'production' })).toBe(true);
		expect(isProductionEnv({ NODE_ENV: 'production' })).toBe(true);
		expect(isProductionEnv({ APP_ENV: 'local', NODE_ENV: 'production' })).toBe(true);
	});

	test('is case-insensitive for production', () => {
		expect(isProductionEnv({ APP_ENV: 'Production' })).toBe(true);
		expect(isProductionEnv({ NODE_ENV: 'PRODUCTION' })).toBe(true);
	});

	test('fails closed when APP_ENV is unset unless NODE_ENV is development or test', () => {
		expect(isProductionEnv({})).toBe(true);
		expect(isProductionEnv({ APP_ENV: ' ' })).toBe(true);
		expect(isProductionEnv({ NODE_ENV: 'staging' })).toBe(true);
		expect(isProductionEnv({ NODE_ENV: 'development' })).toBe(false);
		expect(isProductionEnv({ NODE_ENV: 'Test' })).toBe(false);
	});

	test('keeps known non-production app envs off unless NODE_ENV is production', () => {
		expect(isProductionEnv({ APP_ENV: 'local' })).toBe(false);
		expect(isProductionEnv({ APP_ENV: 'development' })).toBe(false);
		expect(isProductionEnv({ APP_ENV: 'test' })).toBe(false);
		expect(isProductionEnv({ NODE_ENV: 'test' })).toBe(false);
	});

	test('treats staging as production so secrets cannot stay as app-name fallbacks', () => {
		expect(isProductionEnv({ APP_ENV: 'staging' })).toBe(true);
		expect(isProductionEnv({ APP_ENV: 'Staging' })).toBe(true);
	});

	test('default-denies unrecognized APP_ENV values', () => {
		expect(isProductionEnv({ APP_ENV: 'prod' })).toBe(true);
		expect(isProductionEnv({ APP_ENV: 'Prod' })).toBe(true);
		expect(isProductionEnv({ APP_ENV: 'live' })).toBe(true);
	});
});

describe('envFlagEnabled', () => {
	test('is true only for the exact string true', () => {
		expect(envFlagEnabled('true')).toBe(true);
		expect(envFlagEnabled(undefined)).toBe(false);
		expect(envFlagEnabled('false')).toBe(false);
		expect(envFlagEnabled('FALSE')).toBe(false);
		expect(envFlagEnabled('0')).toBe(false);
		expect(envFlagEnabled('off')).toBe(false);
		expect(envFlagEnabled('True')).toBe(false);
	});
});

describe('effectiveAppEnv', () => {
	test('reports APP_ENV when set, otherwise the environment the production rule chose', () => {
		expect(effectiveAppEnv({ APP_ENV: ' staging ' })).toBe('staging');
		expect(effectiveAppEnv({ APP_ENV: 'local', NODE_ENV: 'production' })).toBe('local');
		expect(effectiveAppEnv({})).toBe('production');
		expect(effectiveAppEnv({ NODE_ENV: 'production' })).toBe('production');
		expect(effectiveAppEnv({ NODE_ENV: ' Development ' })).toBe('development');
		expect(effectiveAppEnv({ NODE_ENV: 'test' })).toBe('test');
	});
});
