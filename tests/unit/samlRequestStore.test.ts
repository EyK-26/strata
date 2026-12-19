import { expect, test } from 'bun:test';

import {
	createMemorySamlRequestCache,
	SAML_REQUEST_TTL_MS,
} from '@getstrata/core/auth/saml/samlRequestStore';

test('memory SAML requests are scoped to a flow and expire at the request deadline', async () => {
	const originalNow = Date.now;

	let now = 100_000;

	Date.now = () => now;
	try {
		const requestCache = createMemorySamlRequestCache();

		const primary = requestCache('primary');

		const secondary = requestCache('secondary');

		expect(await primary.saveAsync('request-id', 'primary request')).toEqual({
			value: 'primary request',
			createdAt: now,
		});
		expect(await secondary.getAsync('request-id')).toBeNull();
		expect(await primary.removeAsync(null)).toBeNull();
		expect(await primary.getAsync('request-id')).toBe('primary request');
		expect(await secondary.saveAsync('request-id', 'secondary request')).toEqual({
			value: 'secondary request',
			createdAt: now,
		});
		await primary.saveAsync('other-id', 'request swept on next save');
		now += SAML_REQUEST_TTL_MS - 1;
		expect(await primary.getAsync('request-id')).toBe('primary request');
		expect(await secondary.removeAsync('request-id')).toBe('secondary request');
		expect(await secondary.removeAsync('request-id')).toBeNull();
		now += 1;
		expect(await primary.consumeAsync('request-id')).toBeNull();
		expect(await primary.saveAsync('fresh-id', 'fresh request')).toEqual({
			value: 'fresh request',
			createdAt: now,
		});
		expect(await primary.getAsync('other-id')).toBeNull();
		expect(await primary.consumeAsync('fresh-id')).toBe('fresh request');
		expect(await primary.consumeAsync('fresh-id')).toBeNull();
	} finally {
		Date.now = originalNow;
	}
});
