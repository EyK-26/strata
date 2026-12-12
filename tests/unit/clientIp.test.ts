import { describe, expect, test } from 'bun:test';

import { runWithRequestMeta } from '@getstrata/core/http/requestMetaContext';

import { readClientIp } from '../../src/core/http/clientIp';

describe('readClientIp', () => {
	test('reads the address the server resolved at entry, never a request header', async () => {
		await runWithRequestMeta({ ipAddress: '198.51.100.7', userAgent: null }, () => {
			expect(readClientIp()).toBe('198.51.100.7');
		});
	});

	test('is undefined outside a request or when the server recorded no address', async () => {
		expect(readClientIp()).toBeUndefined();

		await runWithRequestMeta({ ipAddress: null, userAgent: null }, () => {
			expect(readClientIp()).toBeUndefined();
		});
	});
});
