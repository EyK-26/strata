import { describe, expect, test } from 'bun:test';

import {
	createProxyTrust,
	NO_PROXY_TRUST,
	proxyTrustFromEnvironment,
} from '../../src/core/http/proxyTrust';

describe('proxy trust', () => {
	test('without trusted proxies the client is the socket peer', () => {
		expect(NO_PROXY_TRUST.clientAddress('203.0.113.9', '198.51.100.1')).toBe('198.51.100.1');
		expect(NO_PROXY_TRUST.clientAddress('203.0.113.9', '::ffff:198.51.100.1')).toBe('198.51.100.1');
		expect(NO_PROXY_TRUST.clientAddress('203.0.113.9', null)).toBeNull();
		expect(NO_PROXY_TRUST.clientAddress('203.0.113.9', undefined)).toBeNull();
		expect(NO_PROXY_TRUST.trustsForwardedHost('127.0.0.1')).toBe(false);
	});

	test('walks X-Forwarded-For from the peer to the first untrusted address', () => {
		const trust = createProxyTrust({ proxies: ['10.0.0.0/8', '2001:db8::/32'] });

		expect(trust.clientAddress('6.6.6.6, 203.0.113.9, 10.0.0.2', '10.0.0.1')).toBe('203.0.113.9');
		expect(trust.clientAddress('203.0.113.9, 2001:db8::7', '2001:db8::1')).toBe('203.0.113.9');
		// A client cannot reach past an untrusted hop by writing more entries to the left.
		expect(trust.clientAddress('10.9.9.9, 6.6.6.6, 203.0.113.9', '10.0.0.1')).toBe('203.0.113.9');
	});

	test('ignores X-Forwarded-For from a peer that is not a trusted proxy', () => {
		const trust = createProxyTrust({ proxies: ['10.0.0.1'] });

		expect(trust.clientAddress('203.0.113.9', '198.51.100.1')).toBe('198.51.100.1');
		expect(trust.clientAddress('203.0.113.9', '10.0.0.2')).toBe('10.0.0.2');
		expect(trust.clientAddress('203.0.113.9', null)).toBeNull();
	});

	test('a chain of trusted proxies ends at its leftmost entry', () => {
		const trust = createProxyTrust({ proxies: ['10.0.0.0/8'] });

		expect(trust.clientAddress('10.0.0.3, 10.0.0.2', '10.0.0.1')).toBe('10.0.0.3');
		expect(trust.clientAddress(null, '10.0.0.1')).toBe('10.0.0.1');
	});

	test('a malformed hop stops the walk at the last trusted address', () => {
		const trust = createProxyTrust({ proxies: ['10.0.0.0/8'] });

		expect(trust.clientAddress('203.0.113.9, unknown', '10.0.0.1')).toBe('10.0.0.1');
		expect(trust.clientAddress('203.0.113.9, , 10.0.0.2', '10.0.0.1')).toBe('10.0.0.2');
		expect(trust.clientAddress('203.0.113.9, 1.2.3.4.5', '10.0.0.1')).toBe('10.0.0.1');
	});

	test('normalizes ports and IPv4-mapped addresses in hops and peers', () => {
		const trust = createProxyTrust({ proxies: ['10.0.0.0/8'] });

		expect(trust.clientAddress('203.0.113.9:4711', '::ffff:10.0.0.1')).toBe('203.0.113.9');
		expect(trust.clientAddress('[2001:db8::9]:443', '10.0.0.1')).toBe('2001:db8::9');
		expect(trust.clientAddress('[2001:db8::9]', '10.0.0.1')).toBe('2001:db8::9');
		expect(trust.clientAddress('::FFFF:203.0.113.9', '10.0.0.1')).toBe('203.0.113.9');
		expect(trust.clientAddress(' 203.0.113.9 ', '10.0.0.1')).toBe('203.0.113.9');
		expect(
			createProxyTrust({ proxies: ['10.0.0.0/8'], forwardedHost: true }).trustsForwardedHost(
				'::ffff:10.0.0.1',
			),
		).toBe(true);
	});

	test('hop mode trusts a fixed number of proxies, whatever their addresses', () => {
		const one = createProxyTrust({ hops: 1 });

		const two = createProxyTrust({ hops: 2 });

		expect(one.clientAddress('6.6.6.6, 203.0.113.9', '198.51.100.1')).toBe('203.0.113.9');
		expect(two.clientAddress('6.6.6.6, 203.0.113.9', '198.51.100.1')).toBe('6.6.6.6');
		expect(createProxyTrust({ hops: 3 }).clientAddress('203.0.113.9', '198.51.100.1')).toBe(
			'203.0.113.9',
		);
		expect(one.clientAddress(null, '198.51.100.1')).toBe('198.51.100.1');
		expect(one.clientAddress('not-an-ip', '198.51.100.1')).toBe('198.51.100.1');
		// Without addresses there is no proof the peer is a proxy: X-Forwarded-Host stays unbelieved.
		expect(one.trustsForwardedHost('198.51.100.1')).toBe(false);
	});

	test('forwarded hosts need their own opt-in', () => {
		const addresses = createProxyTrust({ proxies: ['127.0.0.1'] });

		expect(addresses.forwardedHost).toBe(false);
		expect(addresses.trustsForwardedHost('127.0.0.1')).toBe(false);
		expect(() => createProxyTrust({ forwardedHost: true })).toThrow(
			'requires trusted proxy addresses',
		);
		expect(() => createProxyTrust({ hops: 1, forwardedHost: true })).toThrow(
			'requires trusted proxy addresses',
		);
	});

	test('only a listed peer is trusted for forwarded hosts', () => {
		const trust = createProxyTrust({ proxies: ['127.0.0.1', '::1'], forwardedHost: true });

		expect(trust.trustsForwardedHost('127.0.0.1')).toBe(true);
		expect(trust.trustsForwardedHost('::1')).toBe(true);
		expect(trust.trustsForwardedHost('127.0.0.2')).toBe(false);
		expect(trust.trustsForwardedHost('localhost')).toBe(false);
		expect(trust.trustsForwardedHost(null)).toBe(false);
		expect(trust.trustsForwardedHost(undefined)).toBe(false);
	});

	test('the policy is frozen and detached from its input', () => {
		const proxies = ['10.0.0.1'];

		const trust = createProxyTrust({ proxies, forwardedHost: true });

		proxies.push('203.0.113.9');

		expect(trust.proxies).toEqual(['10.0.0.1']);
		expect(trust.hops).toBe(0);
		expect(Object.isFrozen(trust)).toBe(true);
		expect(Object.isFrozen(trust.proxies)).toBe(true);
		expect(trust.trustsForwardedHost('203.0.113.9')).toBe(false);
	});

	test('rejects invalid configurations', () => {
		for (const entry of [
			'proxy.internal',
			'10.0.0.0/33',
			'::/129',
			'10.0.0.0/8/1',
			'10.0.0.0/x',
			'0.0.0.0/0',
			'::/0',
		]) {
			expect(() => createProxyTrust({ proxies: [entry] })).toThrow(
				`Invalid trusted proxy "${entry}"`,
			);
		}

		expect(() =>
			createProxyTrust({ proxies: Array.from({ length: 129 }, (_, index) => `10.0.0.${index}`) }),
		).toThrow('At most 128 trusted proxies');

		for (const hops of [-1, 17, 1.5, Number.NaN]) {
			expect(() => createProxyTrust({ hops })).toThrow('integer from 0 to 16');
		}

		expect(() => createProxyTrust({ proxies: ['10.0.0.1'], hops: 1 })).toThrow('not both');
	});
});

describe('proxy trust from the environment', () => {
	test('reads TRUSTED_PROXIES as a comma-separated list', () => {
		const trust = proxyTrustFromEnvironment({ TRUSTED_PROXIES: ' 10.0.0.0/8, ,::1 ' });

		expect(trust.proxies).toEqual(['10.0.0.0/8', '::1']);
		expect(trust.clientAddress('203.0.113.9', '10.1.2.3')).toBe('203.0.113.9');
		expect(trust.trustsForwardedHost('10.1.2.3')).toBe(false);
	});

	test('reads TRUST_FORWARDED_HOST as an opt-in for the listed proxies', () => {
		const trust = proxyTrustFromEnvironment({
			TRUSTED_PROXIES: '10.0.0.0/8',
			TRUST_FORWARDED_HOST: 'true',
		});

		expect(trust.trustsForwardedHost('10.1.2.3')).toBe(true);
		expect(
			proxyTrustFromEnvironment({ TRUSTED_PROXIES: '10.0.0.0/8', TRUST_FORWARDED_HOST: 'false' })
				.forwardedHost,
		).toBe(false);
		// Anything but exactly true or false is a mistake, not a silent "off".
		for (const value of ['yes', ' true ', 'TRUE']) {
			expect(() =>
				proxyTrustFromEnvironment({ TRUSTED_PROXIES: '10.0.0.0/8', TRUST_FORWARDED_HOST: value }),
			).toThrow(`TRUST_FORWARDED_HOST=${JSON.stringify(value)}: expected true or false`);
		}

		expect(() => proxyTrustFromEnvironment({ TRUST_FORWARDED_HOST: 'true' })).toThrow(
			'requires trusted proxy addresses',
		);
	});

	test('reads TRUSTED_PROXY_HOPS as a count', () => {
		expect(proxyTrustFromEnvironment({ TRUSTED_PROXY_HOPS: '2' }).hops).toBe(2);
		expect(() => proxyTrustFromEnvironment({ TRUSTED_PROXY_HOPS: ' 2 ' })).toThrow(
			'TRUSTED_PROXY_HOPS=" 2 ": expected an integer between 0 and 16',
		);
		expect(proxyTrustFromEnvironment({ TRUSTED_PROXY_HOPS: '' }).hops).toBe(0);
		expect(() => proxyTrustFromEnvironment({ TRUSTED_PROXY_HOPS: 'two' })).toThrow(
			'TRUSTED_PROXY_HOPS="two": expected an integer between 0 and 16',
		);
		expect(() => proxyTrustFromEnvironment({ TRUSTED_PROXY_HOPS: '1e1' })).toThrow(
			'TRUSTED_PROXY_HOPS="1e1": expected an integer between 0 and 16',
		);
		expect(() => proxyTrustFromEnvironment({ TRUSTED_PROXY_HOPS: '17' })).toThrow(
			'TRUSTED_PROXY_HOPS="17": expected an integer between 0 and 16',
		);
	});

	test('trusts nothing by default', () => {
		const trust = proxyTrustFromEnvironment({});

		expect(trust.proxies).toEqual([]);
		expect(trust.hops).toBe(0);
	});

	test('the removed TRUST_FORWARDED_FOR stops startup until a replacement is set', () => {
		expect(() => proxyTrustFromEnvironment({ TRUST_FORWARDED_FOR: 'true' })).toThrow(
			'TRUST_FORWARDED_FOR was removed. Set TRUSTED_PROXIES',
		);
		expect(
			proxyTrustFromEnvironment({ TRUST_FORWARDED_FOR: 'true', TRUSTED_PROXIES: '10.0.0.1' })
				.proxies,
		).toEqual(['10.0.0.1']);
		expect(
			proxyTrustFromEnvironment({ TRUST_FORWARDED_FOR: 'true', TRUSTED_PROXY_HOPS: '1' }).hops,
		).toBe(1);
		expect(proxyTrustFromEnvironment({ TRUST_FORWARDED_FOR: 'false' }).hops).toBe(0);
	});
});
