import { describe, expect, test } from 'bun:test';

import { hasMany } from '@getstrata/core/database/relationships';
import { ValidationError } from '@getstrata/core/errors/http';
import { readClientIp } from '@getstrata/core/http/clientIp';
import { NO_PROXY_TRUST, proxyTrustFromEnvironment } from '@getstrata/core/http/proxyTrust';
import { createdResponse, jsonResponse, withErrorHandling } from '@getstrata/core/http/response';
import {
	isRlsTenancy,
	isTenancyEnabled,
	readTenancyDriver,
} from '@getstrata/core/tenant/tenancyConfig';

describe('published subpath surface', () => {
	test('http/response exports JSON helpers', () => {
		expect(typeof jsonResponse).toBe('function');
		expect(typeof createdResponse).toBe('function');
		expect(typeof withErrorHandling).toBe('function');
		expect(jsonResponse({ ok: true }).status).toBe(200);
	});

	test('errors/http exports ValidationError for instanceof checks', () => {
		expect(new ValidationError()).toBeInstanceOf(ValidationError);
	});

	test('database/relationships exports relation helpers', () => {
		expect(typeof hasMany).toBe('function');
	});

	test('http/clientIp and http/proxyTrust export the client address helpers', () => {
		expect(readClientIp()).toBeUndefined();
		expect(proxyTrustFromEnvironment({}).proxies).toEqual([]);
		expect(NO_PROXY_TRUST.trustsForwardedHost('127.0.0.1')).toBe(false);
	});

	test('tenant/tenancyConfig exports rls and none and rejects the retired mode', () => {
		expect(readTenancyDriver({})).toBe('rls');
		expect(isTenancyEnabled({ TENANCY_DRIVER: 'none' })).toBe(false);
		expect(isRlsTenancy({ TENANCY_DRIVER: 'rls' })).toBe(true);
		expect(isTenancyEnabled({ TENANCY_DRIVER: 'rls' })).toBe(true);
		expect(() => readTenancyDriver({ TENANCY_DRIVER: 'column' })).toThrow('TENANCY_DRIVER');
	});
});
