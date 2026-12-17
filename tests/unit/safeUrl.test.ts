import { afterEach, describe, expect, test } from 'bun:test';

import {
	assertSafeOutboundUrl,
	assertSafeOutboundUrlResolved as resolveNativeUrl,
	type DnsLookup,
	isBlockedHostname,
	isBlockedIpAddress,
	pinUrlToAddress,
	resolveSafeOutboundTarget as resolveNativeTarget,
	type SafeOutboundOptions,
} from '@getstrata/core/security/safeUrl';

import { restoreEnvVar } from '../helpers/restoreEnv';

let lookup: DnsLookup | undefined;

function assertSafeOutboundUrlResolved(input: string, options: SafeOutboundOptions = {}) {
	return resolveNativeUrl(input, { lookup, ...options });
}

function resolveSafeOutboundTarget(input: string, options: SafeOutboundOptions = {}) {
	return resolveNativeTarget(input, { lookup, ...options });
}

afterEach(() => {
	lookup = undefined;
});

describe('assertSafeOutboundUrl', () => {
	test('accepts public https URLs', () => {
		const parsed = assertSafeOutboundUrl('https://hooks.example.com/strata');

		expect(parsed.hostname).toBe('hooks.example.com');
	});

	test('rejects localhost and private networks', () => {
		expect(() => assertSafeOutboundUrl('https://127.0.0.1/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://localhost/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://10.0.0.5/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://169.254.169.254/latest/meta-data')).toThrow(
			/blocked host/,
		);
		expect(() => assertSafeOutboundUrl('https://100.64.0.1/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://198.18.0.1/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://2130706433/hook')).toThrow(/blocked host/);
	});

	test('rejects non-https URLs by default', () => {
		expect(() => assertSafeOutboundUrl('http://hooks.example.com/strata')).toThrow(/HTTPS/);
	});

	test('allows http URLs outside production when configured', () => {
		const parsed = assertSafeOutboundUrl('http://hooks.example.com/strata', {
			allowHttp: true,
		});

		expect(parsed.protocol).toBe('http:');
	});

	test('rejects invalid urls, credentials, and blocked networks', () => {
		expect(() => assertSafeOutboundUrl('not-a-url')).toThrow('Webhook URL is invalid.');
		expect(() => assertSafeOutboundUrl('https://user:pass@hooks.example.com/hook')).toThrow(
			/credentials/,
		);
		expect(() => assertSafeOutboundUrl('https://192.168.1.10/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://172.16.0.2/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://0.0.0.0/hook')).toThrow(/blocked host/);
		expect(() => assertSafeOutboundUrl('https://[::1]/hook')).toThrow(/blocked host/);
		expect(assertSafeOutboundUrl('https://[2001:4860:4860::8888]/hook').hostname).toBe(
			'[2001:4860:4860::8888]',
		);
	});
});

describe('assertSafeOutboundUrlResolved', () => {
	test('skips DNS lookup when resolveDns is false', async () => {
		await expect(
			assertSafeOutboundUrlResolved('https://example.com/hook', { resolveDns: false }),
		).resolves.toMatchObject({ hostname: 'example.com' });
	});

	test('rejects hostnames that resolve to private addresses', async () => {
		lookup = async () => [{ address: '10.0.0.8', family: 4 }];

		await expect(
			assertSafeOutboundUrlResolved('https://public.example.com/hook', {
				allowHttp: true,
				resolveDns: true,
			}),
		).rejects.toThrow(/blocked host/);
	});

	test('accepts hostnames that resolve to public addresses', async () => {
		lookup = async () => [{ address: '8.8.8.8', family: 4 }];

		await expect(
			assertSafeOutboundUrlResolved('https://public.example.com/hook', {
				allowHttp: true,
				resolveDns: true,
			}),
		).resolves.toMatchObject({ hostname: 'public.example.com' });
	});

	test('treats DNS resolution failures as a blocked host', async () => {
		lookup = async () => {
			throw new Error('ENOTFOUND');
		};
		await expect(assertSafeOutboundUrlResolved('https://missing.example.com/hook')).rejects.toThrow(
			/blocked host/,
		);
	});

	test('rejects empty DNS results and skips lookup for private allowlists', async () => {
		lookup = async () => [];
		await expect(assertSafeOutboundUrlResolved('https://public.example.com/hook')).rejects.toThrow(
			/blocked host/,
		);
		await expect(
			assertSafeOutboundUrlResolved('https://10.0.0.8/hook', { allowPrivate: true }),
		).resolves.toMatchObject({ hostname: '10.0.0.8' });
	});

	test('ignores allowPrivate and skipped DNS in production', async () => {
		const previous = process.env.APP_ENV;

		process.env.APP_ENV = 'production';
		lookup = async () => [{ address: '10.0.0.1', family: 4 }];
		try {
			expect(() => assertSafeOutboundUrl('https://10.0.0.8/hook', { allowPrivate: true })).toThrow(
				/blocked host/,
			);
			await expect(
				resolveSafeOutboundTarget('https://public.example.com/hook', {
					allowPrivate: true,
					resolveDns: false,
				}),
			).rejects.toThrow(/blocked host/);
		} finally {
			restoreEnvVar('APP_ENV', previous);
		}
	});

	test('skips DNS lookup for public literal IP hostnames', async () => {
		lookup = async () => {
			throw new Error('DNS should not run for literal IPs');
		};

		await expect(resolveSafeOutboundTarget('https://8.8.8.8/hook')).resolves.toMatchObject({
			addresses: ['8.8.8.8'],
		});
		await expect(
			resolveSafeOutboundTarget('https://[2001:4860:4860::8888]/hook'),
		).resolves.toMatchObject({
			addresses: ['[2001:4860:4860::8888]'],
		});
	});
});

describe('isBlockedHostname', () => {
	test('flags metadata and internal host suffixes', () => {
		expect(isBlockedHostname('metadata.google.internal')).toBe(true);
		expect(isBlockedHostname('service.local')).toBe(true);
		expect(isBlockedHostname('')).toBe(true);
		expect(isBlockedHostname('0.1.2.3')).toBe(true);
		expect(isBlockedHostname('8.8.8.8')).toBe(false);
		expect(isBlockedHostname('hooks.example.com')).toBe(false);
		expect(isBlockedHostname('100.64.1.2')).toBe(true);
		expect(isBlockedHostname('2130706433')).toBe(true);
		expect(isBlockedHostname('0x7f.0.0.1')).toBe(true);
		expect(isBlockedHostname('012.0.0.1')).toBe(true);
		expect(isBlockedHostname('198.19.1.1')).toBe(true);
		expect(isBlockedHostname('fe80::1')).toBe(true);
		expect(isBlockedHostname('fc00::1')).toBe(true);
		expect(isBlockedHostname('ff00::1')).toBe(true);
		expect(isBlockedHostname('::')).toBe(true);
		expect(isBlockedHostname('::1')).toBe(true);
		expect(isBlockedHostname('0:0:0:0:0:0:0:1')).toBe(true);
		expect(isBlockedHostname('::ffff:10.0.0.1')).toBe(true);
		expect(isBlockedHostname('::ffff:8.8.8.8')).toBe(false);
		expect(isBlockedHostname('2001:4860:4860::8888')).toBe(false);
		expect(isBlockedHostname('fe80::1%eth0')).toBe(true);
		expect(isBlockedHostname('1:2:3:4:5:6:7:8:9')).toBe(true);
		expect(isBlockedHostname('1::2::3')).toBe(true);
		expect(isBlockedHostname('gggg::1')).toBe(true);
		expect(isBlockedHostname('1:2:3:4:5:6:7:zzzz')).toBe(true);
		expect(isBlockedHostname('256.1.1.1')).toBe(true);
		expect(isBlockedHostname('08.1.1.1')).toBe(true);
		expect(isBlockedHostname('0x100.1.1.1')).toBe(true);
		expect(isBlockedHostname('4294967296')).toBe(true);
		expect(isBlockedHostname('10..0.1')).toBe(true);
		expect(isBlockedHostname('0400.1.1.1')).toBe(true);
		expect(isBlockedHostname('::ffff:012.0.0.1')).toBe(true);
		expect(isBlockedHostname('::ffff:0x7f.0.0.1')).toBe(true);
		expect(isBlockedHostname('::ffff:08.1.1.1')).toBe(true);
		expect(isBlockedHostname('::ffff:0x100.1.1.1')).toBe(true);
		expect(isBlockedHostname('::ffff:0400.1.1.1')).toBe(true);
		expect(isBlockedHostname('::ffff:10..0.1')).toBe(true);
		expect(isBlockedHostname('::ffff:1.2.3')).toBe(true);
		expect(isBlockedHostname('::ffff:10.0.0.abc')).toBe(true);
		expect(isBlockedHostname('::ffff:256.1.1.1')).toBe(true);
		expect(isBlockedHostname('::ffff:010.010.010.010')).toBe(true);
		expect(isBlockedHostname('::ffff:999.1.1.1')).toBe(true);
		expect(isBlockedHostname('1:2:3:4:5:6:7::8:9')).toBe(true);
		expect(isBlockedHostname('1::gggg')).toBe(true);
		expect(isBlockedHostname('1:2:3:4:5:6:7:8g')).toBe(true);
		expect(isBlockedHostname('[::1]')).toBe(true);
		expect(isBlockedHostname('[2001:4860:4860::8888]')).toBe(false);
		expect(isBlockedHostname('[::ffff:10.0.0.1]')).toBe(true);
	});
});

describe('pinUrlToAddress', () => {
	test('rewrites the hostname to the resolved address and keeps the original path', () => {
		expect(pinUrlToAddress(new URL('https://example.com/hook'), '1.1.1.1').toString()).toBe(
			'https://1.1.1.1/hook',
		);
		expect(pinUrlToAddress(new URL('https://example.com/hook'), '2001:4860:4860::8888').href).toBe(
			'https://[2001:4860:4860::8888]/hook',
		);
		expect(
			pinUrlToAddress(new URL('https://example.com:8443/hook'), '2001:4860:4860::8888').href,
		).toBe('https://[2001:4860:4860::8888]:8443/hook');
		expect(
			pinUrlToAddress(new URL('https://example.com/hook'), '[2001:4860:4860::8888]').href,
		).toBe('https://[2001:4860:4860::8888]/hook');
	});
});

test('native resolver errors fail closed when no resolver is injected', async () => {
	lookup = async () => [{ address: '93.184.216.34', family: 4 }];
	lookup = undefined;
	// DNS labels over 63 bytes are invalid; the native resolver rejects this locally.
	await expect(resolveSafeOutboundTarget(`https://${'a'.repeat(64)}.invalid/hook`)).rejects.toThrow(
		'blocked host',
	);
});

describe('special-purpose address policy', () => {
	// [address, blocked, reason]
	const ipv4Cases: readonly (readonly [string, boolean, string])[] = [
		['0.0.0.1', true, 'this network'],
		['10.255.255.255', true, 'private-use'],
		['100.64.0.0', true, 'shared address space start'],
		['100.127.255.255', true, 'shared address space end'],
		['100.128.0.0', false, 'just past shared address space'],
		['100.63.255.255', false, 'just before shared address space'],
		['127.255.255.254', true, 'loopback'],
		['169.254.169.254', true, 'link-local metadata'],
		['172.15.255.255', false, 'just before 172.16/12'],
		['172.16.0.0', true, 'private-use 172.16/12 start'],
		['172.31.255.255', true, 'private-use 172.16/12 end'],
		['172.32.0.0', false, 'just past 172.16/12'],
		['192.0.0.0', true, 'IETF protocol assignments start'],
		['192.0.0.170', true, 'NAT64 discovery'],
		['192.0.0.255', true, 'IETF protocol assignments end'],
		['192.0.1.0', false, 'just past 192.0.0.0/24'],
		['192.0.2.1', true, 'TEST-NET-1'],
		['192.88.99.1', true, 'deprecated 6to4 relay anycast'],
		['192.168.0.1', true, 'private-use'],
		['198.17.255.255', false, 'just before benchmarking'],
		['198.18.0.0', true, 'benchmarking start'],
		['198.19.255.255', true, 'benchmarking end'],
		['198.20.0.0', false, 'just past benchmarking'],
		['198.51.100.7', true, 'TEST-NET-2'],
		['203.0.113.9', true, 'TEST-NET-3'],
		['223.255.255.255', false, 'last unicast address before multicast'],
		['224.0.0.1', true, 'multicast'],
		['239.255.255.255', true, 'multicast end'],
		['240.0.0.1', true, 'reserved'],
		['255.255.255.255', true, 'limited broadcast'],
		['8.8.8.8', false, 'public'],
		['1.1.1.1', false, 'public'],
	];

	const ipv6Cases: readonly (readonly [string, boolean, string])[] = [
		['::', true, 'unspecified'],
		['::1', true, 'loopback'],
		['::ffff:169.254.169.254', true, 'IPv4-mapped metadata'],
		['::ffff:a9fe:a9fe', true, 'IPv4-mapped metadata, hex form'],
		['::ffff:8.8.8.8', false, 'IPv4-mapped public'],
		['::a9fe:a9fe', true, 'IPv4-compatible metadata'],
		['::127.0.0.1', true, 'IPv4-compatible loopback, dotted form'],
		['::808:808', false, 'IPv4-compatible public'],
		['::ffff:0:a00:5', true, 'IPv4-translated private'],
		['::ffff:0:808:808', false, 'IPv4-translated public'],
		['64:ff9b::a9fe:a9fe', true, 'NAT64 metadata'],
		['64:ff9b::7f00:1', true, 'NAT64 loopback'],
		['64:ff9b::a00:5', true, 'NAT64 private'],
		['64:ff9b::10.0.0.5', true, 'NAT64 private, dotted form'],
		['64:ff9b::808:808', false, 'NAT64 public'],
		['64:ff9b:1::808:808', true, 'local-use NAT64 is not globally reachable'],
		['64:ff9b:1:ffff:ffff:ffff:ffff:ffff', true, 'local-use NAT64 end'],
		['2002:a9fe:a9fe::1', true, '6to4 metadata'],
		['2002:7f00:1::', true, '6to4 loopback'],
		['2002:c0a8:101::1', true, '6to4 private'],
		['2002:808:808::1', false, '6to4 public'],
		['100::1', true, 'discard-only'],
		['2001::1', true, 'Teredo'],
		['2001:2::1', true, 'benchmarking'],
		['2001:1ff:ffff::1', true, 'IETF protocol assignments end'],
		['2001:200::1', false, 'just past 2001::/23'],
		['2001:db8::1', true, 'documentation'],
		['3fff::1', true, 'documentation 3fff::/20'],
		['3fff:fff::1', true, 'documentation 3fff::/20 end'],
		['3fff:1000::1', false, 'just past 3fff::/20'],
		['5f00::1', true, 'SRv6 SIDs'],
		['fc00::1', true, 'unique local'],
		['fdff:ffff::1', true, 'unique local end'],
		['fe80::1', true, 'link-local'],
		['fec0::1', true, 'site-local'],
		['feff::1', true, 'site-local end'],
		['ff02::1', true, 'multicast'],
		['4000::1', true, 'outside global unicast 2000::/3'],
		['1fff:ffff::1', true, 'just before global unicast'],
		['2000::1', false, 'global unicast start'],
		['3ffe:ffff::1', false, 'global unicast before 3fff::/20'],
		['2606:4700:4700::1111', false, 'public'],
		['1.2.3.4::1', true, 'dotted IPv4 is only valid in the last 32 bits'],
		[':1::2', true, 'stray leading colon'],
		['1:2:3:4::5:6:7:8', true, '"::" that stands for no group'],
		['::ffff:1.2.3.4.5', true, 'malformed dotted tail'],
	];

	test.each([...ipv4Cases, ...ipv6Cases])('%s literal: blocked=%p (%s)', (address, blocked) => {
		expect(isBlockedIpAddress(address)).toBe(blocked);
		expect(isBlockedHostname(address.includes(':') ? `[${address}]` : address)).toBe(blocked);
	});

	test.each([...ipv4Cases, ...ipv6Cases].filter(([address]) => URL.canParse(urlFor(address))))(
		'%s URL literal: blocked=%p (%s)',
		async (address, blocked) => {
			lookup = async () => {
				throw new Error('DNS should not run for literal IPs');
			};

			const request = resolveSafeOutboundTarget(urlFor(address), { production: true });

			if (blocked) {
				await expect(request).rejects.toThrow(/blocked host/);
			} else {
				await expect(request).resolves.toMatchObject({ url: expect.any(URL) });
			}
		},
	);

	test.each([...ipv4Cases, ...ipv6Cases])(
		'%s DNS answer: blocked=%p (%s)',
		async (address, blocked) => {
			lookup = async () => [
				{ address: '8.8.4.4', family: 4 },
				{ address, family: address.includes(':') ? 6 : 4 },
			];

			const request = resolveSafeOutboundTarget('https://hooks.example.com/hook', {
				production: true,
			});

			if (blocked) {
				await expect(request).rejects.toThrow(/blocked host/);
			} else {
				await expect(request).resolves.toMatchObject({
					addresses: ['8.8.4.4', address],
				});
			}
		},
	);

	test('judges a fully qualified hostname without its root dot', () => {
		expect(isBlockedHostname('localhost.')).toBe(true);
		expect(isBlockedHostname('metadata.google.internal.')).toBe(true);
		expect(isBlockedHostname('printer.local.')).toBe(true);
		expect(isBlockedHostname('127.0.0.1.')).toBe(true);
		expect(isBlockedHostname('.')).toBe(true);
		expect(isBlockedHostname('hooks.example.com.')).toBe(false);
		expect(() => assertSafeOutboundUrl('https://localhost./hook')).toThrow(/blocked host/);
	});
});

function urlFor(address: string): string {
	return `https://${address.includes(':') ? `[${address}]` : address}/hook`;
}
