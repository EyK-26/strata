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

/** Expand an IPv6 address to its eight hextets; undefined when it is not one. */
function ipv6Hextets(address: string): number[] | undefined {
	const zoneless = address.split('%', 1)[0] ?? '';

	const halves = zoneless.split('::');

	if (halves.length > 2) {
		return undefined;
	}

	const parse = (half: string | undefined): number[] | undefined => {
		const parts = half ? half.split(':') : [];

		const hextets: number[] = [];

		for (const [index, part] of parts.entries()) {
			if (index === parts.length - 1 && part.includes('.')) {
				const fields = part.split('.');

				if (
					fields.length !== 4 ||
					fields.some((field) => !/^\d{1,3}$/.test(field) || Number(field) > 255)
				) {
					return undefined;
				}

				const octets = fields.map(Number);

				hextets.push(
					(octets[0] ?? 0) * 256 + (octets[1] ?? 0),
					(octets[2] ?? 0) * 256 + (octets[3] ?? 0),
				);
				continue;
			}

			if (!/^[0-9a-f]{1,4}$/i.test(part)) {
				return undefined;
			}

			hextets.push(Number.parseInt(part, 16));
		}

		return hextets;
	};

	const head = parse(halves[0]);

	const tail = parse(halves[1]);

	if (!head || !tail) {
		return undefined;
	}

	const missing = 8 - head.length - tail.length;

	if (halves.length === 1 ? missing !== 0 : missing < 1) {
		return undefined;
	}

	return [...head, ...Array<number>(halves.length === 1 ? 0 : missing).fill(0), ...tail];
}

/**
 * The identity a throttle counts for an address. One IPv6 subscriber holds a whole /64, so
 * counting each address separately would hand them billions of fresh buckets: IPv6
 * addresses count per /64 prefix. IPv4 (including IPv4-mapped IPv6) counts per address.
 */
function throttleAddressIdentity(address: string): string {
	const hextets = ipv6Hextets(address);

	if (!hextets) {
		return address;
	}

	const mappedIpv4 = hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff;

	if (mappedIpv4) {
		const [high = 0, low = 0] = hextets.slice(6);

		return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
	}

	return `${hextets
		.slice(0, 4)
		.map((hextet) => hextet.toString(16))
		.join(':')}::/64`;
}

export { isPrivateAddress, readClientIp, throttleAddressIdentity, trustForwardedFor };
