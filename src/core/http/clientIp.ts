import { isIP } from 'node:net';

import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';

type EnvRecord = Record<string, string | undefined>;

function trustForwardedFor(env: EnvRecord = {}): boolean {
	return (env.TRUST_FORWARDED_FOR ?? 'false') === 'true';
}

function isPrivateAddress(address: string): boolean {
	const ip = address.replace(/^::ffff:/i, '');

	return (
		ip === '::1' ||
		ip === 'localhost' ||
		/^127\./.test(ip) ||
		/^10\./.test(ip) ||
		/^192\.168\./.test(ip) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
		/^169\.254\./.test(ip) ||
		/^f[cd][0-9a-f]{2}:/i.test(ip) ||
		/^fe80:/i.test(ip)
	);
}

/**
 * Proxies append to X-Forwarded-For, so the client-controlled entries are on
 * the left. Take the rightmost public hop; fall back to the rightmost entry
 * when every hop is private (an internal client).
 */
function forwardedClientIp(request: Request): string | undefined {
	const hops = (request.headers.get('x-forwarded-for') ?? '')
		.split(',')
		.map((hop) => hop.trim())
		.filter(Boolean);

	for (let index = hops.length - 1; index >= 0; index -= 1) {
		const hop = hops[index];

		if (hop && !isPrivateAddress(hop)) {
			return hop;
		}
	}

	if (hops.length > 0) {
		return hops[hops.length - 1];
	}

	return request.headers.get('x-real-ip')?.trim() || undefined;
}

/** Forwarded headers only when trusted; otherwise the socket address the server recorded. */
function readClientIp(request: Request, env: EnvRecord = {}): string | undefined {
	if (trustForwardedFor(env)) {
		const forwarded = forwardedClientIp(request);

		if (forwarded) {
			return forwarded;
		}
	}

	return currentRequestMeta().ipAddress ?? undefined;
}

/** The eight hextets of an address `isIP` accepted as IPv6. */
function ipv6Hextets(address: string): number[] {
	const zoneless = address.split('%', 1)[0] ?? '';

	const parse = (half: string): number[] =>
		half
			? half.split(':').flatMap((part) => {
					if (!part.includes('.')) {
						return [Number.parseInt(part, 16)];
					}

					const [a = 0, b = 0, c = 0, d = 0] = part.split('.').map(Number);

					return [a * 256 + b, c * 256 + d];
				})
			: [];

	const [head = '', tail] = zoneless.split('::');

	const front = parse(head);

	const back = tail === undefined ? [] : parse(tail);

	return [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
}

/** IPv4 inside IPv6: mapped (::ffff:0:0/96) and the NAT64 well-known prefix (64:ff9b::/96). */
function embeddedIpv4(hextets: readonly number[]): string | undefined {
	const prefix = hextets.slice(0, 6);

	const mapped = prefix.slice(0, 5).every((hextet) => hextet === 0) && prefix[5] === 0xffff;

	const nat64 = prefix[0] === 0x64 && prefix[1] === 0xff9b && prefix.slice(2).every((h) => h === 0);

	if (!mapped && !nat64) {
		return undefined;
	}

	const [high = 0, low = 0] = hextets.slice(6);

	return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * The identity a throttle counts for an address. One IPv6 subscriber holds a whole /64, so
 * counting each address separately would hand them billions of fresh buckets: IPv6
 * addresses count per /64 prefix. IPv4, and IPv4 carried in IPv6 (mapped or NAT64), counts
 * per IPv4 address; other addresses in ::/64 (loopback, the deprecated IPv4-compatible
 * form) count per address, so translated clients are never merged into one bucket.
 */
function throttleAddressIdentity(address: string): string {
	if (isIP(address) !== 6) {
		return address;
	}

	const hextets = ipv6Hextets(address);

	const ipv4 = embeddedIpv4(hextets);

	if (ipv4) {
		return ipv4;
	}

	const hex = hextets.map((hextet) => hextet.toString(16));

	if (hextets.slice(0, 4).every((hextet) => hextet === 0)) {
		return hex.join(':');
	}

	return `${hex.slice(0, 4).join(':')}::/64`;
}

export { isPrivateAddress, readClientIp, throttleAddressIdentity, trustForwardedFor };
