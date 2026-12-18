import { lookup as dnsLookupImpl } from 'node:dns/promises';

import { BadRequestError } from '@getstrata/core/errors/http';

import { isProductionEnv } from '../runtime/appEnv';

type DnsLookupResult = { address: string; family: number };

const BLOCKED_HOSTNAMES = new Set([
	'localhost',
	'127.0.0.1',
	'0.0.0.0',
	'::1',
	'metadata.google.internal',
]);

type Ipv4Octets = readonly [number, number, number, number];

function parseOctet(part: string): number | null {
	if (!/^(0|[1-9]\d{0,2})$/u.test(part)) {
		return null;
	}

	const value = Number.parseInt(part, 10);

	if (!Number.isInteger(value) || value < 0 || value > 255) {
		return null;
	}

	return value;
}

function parseCanonicalDottedDecimal(hostname: string): Ipv4Octets | null {
	const parts = hostname.split('.');

	if (parts.length !== 4) {
		return null;
	}

	const [a, b, c, d] = parts.map(parseOctet);

	if (
		typeof a !== 'number' ||
		typeof b !== 'number' ||
		typeof c !== 'number' ||
		typeof d !== 'number'
	) {
		return null;
	}

	return [a, b, c, d];
}

function parseDottedIpv4(hostname: string): Ipv4Octets | null {
	return parseCanonicalDottedDecimal(hostname);
}

/**
 * IPv4 ranges from the IANA IPv4 Special-Purpose Address Registry that are not globally reachable,
 * plus multicast and the reserved class E block (which includes limited broadcast). Each entry is a
 * network address and a prefix length.
 */
const BLOCKED_IPV4_RANGES: readonly (readonly [Ipv4Octets, number])[] = [
	[[0, 0, 0, 0], 8], // "this network" (RFC 791)
	[[10, 0, 0, 0], 8], // private-use (RFC 1918)
	[[100, 64, 0, 0], 10], // shared address space (RFC 6598)
	[[127, 0, 0, 0], 8], // loopback (RFC 1122)
	[[169, 254, 0, 0], 16], // link-local, including cloud metadata (RFC 3927)
	[[172, 16, 0, 0], 12], // private-use (RFC 1918)
	[[192, 0, 0, 0], 24], // IETF protocol assignments (RFC 6890)
	[[192, 0, 2, 0], 24], // documentation TEST-NET-1 (RFC 5737)
	[[192, 88, 99, 0], 24], // deprecated 6to4 relay anycast (RFC 7526)
	[[192, 168, 0, 0], 16], // private-use (RFC 1918)
	[[198, 18, 0, 0], 15], // benchmarking (RFC 2544)
	[[198, 51, 100, 0], 24], // documentation TEST-NET-2 (RFC 5737)
	[[203, 0, 113, 0], 24], // documentation TEST-NET-3 (RFC 5737)
	[[224, 0, 0, 0], 4], // multicast (RFC 5771)
	[[240, 0, 0, 0], 4], // reserved, including limited broadcast 255.255.255.255 (RFC 1112, RFC 919)
];

function ipv4ToNumber(octets: readonly number[]): number {
	const [a = 0, b = 0, c = 0, d = 0] = octets;

	return ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
}

function isBlockedIpv4Octets(octets: readonly number[]): boolean {
	const value = ipv4ToNumber(octets);

	return BLOCKED_IPV4_RANGES.some(([network, prefix]) => {
		const shift = 32 - prefix;

		return value >>> shift === ipv4ToNumber(network) >>> shift;
	});
}

function parseIpv6Group(part: string): number | null {
	if (!/^[0-9a-f]{1,4}$/u.test(part)) {
		return null;
	}

	return Number.parseInt(part, 16);
}

function parseIpv6Groups(parts: readonly string[], allowIpv4Tail: boolean): number[] | null {
	const values: number[] = [];

	for (const [index, part] of parts.entries()) {
		if (allowIpv4Tail && index === parts.length - 1 && part.includes('.')) {
			// RFC 4291 2.2: the last 32 bits may be written as a dotted-decimal IPv4 address.
			const octets = parseDottedIpv4(part);

			if (!octets) {
				return null;
			}

			values.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
			continue;
		}

		const value = parseIpv6Group(part);

		if (value === null) {
			return null;
		}

		values.push(value);
	}

	return values;
}

function expandIpv6(hostname: string): number[] | null {
	const trimmed = hostname.trim().toLowerCase();

	const unbracketed =
		trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;

	if (unbracketed.includes('%')) {
		return null;
	}

	const halves = unbracketed.split('::');

	if (halves.length > 2) {
		return null;
	}

	if (halves.length === 1) {
		const values = parseIpv6Groups(unbracketed.split(':'), true);

		return values?.length === 8 ? values : null;
	}

	const head = parseIpv6Groups(halves[0] ? halves[0].split(':') : [], false);

	const tail = parseIpv6Groups(halves[1] ? halves[1].split(':') : [], true);

	// "::" stands for at least one zero group.
	if (!head || !tail || head.length + tail.length > 7) {
		return null;
	}

	return [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

function embeddedIpv4(high: number, low: number): Ipv4Octets {
	return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function groupsStartWith(groups: readonly number[], prefix: readonly number[]): boolean {
	return prefix.every((value, index) => groups[index] === value);
}

/**
 * IPv6 policy, from the IANA IPv6 Special-Purpose Address Registry. Only the global unicast block
 * 2000::/3 is reachable, minus its special-purpose ranges. Transition formats that carry an IPv4
 * address (IPv4-mapped, IPv4-compatible, SIIT-translated, the NAT64 well-known prefix and 6to4) are
 * judged by the IPv4 address they embed, because the network delivers them to that address.
 */
function isBlockedIpv6Groups(groups: readonly number[]): boolean {
	const [first = 0, second = 0, third = 0] = groups;

	const embedded = embeddedIpv4(groups[6] ?? 0, groups[7] ?? 0);

	if (
		groupsStartWith(groups, [0, 0, 0, 0, 0]) &&
		(groups[5] === 0 || groups[5] === 0xffff) // ::/96 compatible, ::ffff:0:0/96 mapped
	) {
		return isBlockedIpv4Octets(embedded);
	}

	if (groupsStartWith(groups, [0, 0, 0, 0, 0xffff, 0])) {
		// ::ffff:0:0:0/96 IPv4-translated (RFC 2765)
		return isBlockedIpv4Octets(embedded);
	}

	if (groupsStartWith(groups, [0x64, 0xff9b, 0, 0, 0, 0])) {
		// 64:ff9b::/96 NAT64 well-known prefix (RFC 6052)
		return isBlockedIpv4Octets(embedded);
	}

	if (first === 0x2002) {
		// 2002::/16 6to4 (RFC 3056): the IPv4 address follows the prefix.
		return isBlockedIpv4Octets(embeddedIpv4(second, third));
	}

	if ((first & 0xe000) !== 0x2000) {
		// Outside 2000::/3: unspecified, loopback, 64:ff9b:1::/48 local-use NAT64, discard-only
		// 100::/64, SRv6 5f00::/16, ULA fc00::/7, site-local fec0::/10, link-local fe80::/10,
		// multicast ff00::/8 and unassigned space.
		return true;
	}

	if (first === 0x2001 && second < 0x0200) {
		// 2001::/23 IETF protocol assignments, including Teredo 2001::/32 and benchmarking.
		return true;
	}

	if (first === 0x2001 && second === 0x0db8) {
		// 2001:db8::/32 documentation (RFC 3849)
		return true;
	}

	// 3fff::/20 documentation (RFC 9637)
	return first === 0x3fff && (second & 0xf000) === 0;
}

function isBlockedIpv6(hostname: string): boolean {
	const groups = expandIpv6(hostname);

	return groups ? isBlockedIpv6Groups(groups) : true;
}

function isBlockedHostname(hostname: string): boolean {
	// A fully qualified name may end in the root label's dot ("localhost."); judge it without it.
	const normalized = hostname.trim().toLowerCase().replace(/\.$/u, '');

	if (normalized.length === 0) {
		return true;
	}

	if (BLOCKED_HOSTNAMES.has(normalized)) {
		return true;
	}

	if (normalized.endsWith('.local') || normalized.endsWith('.internal')) {
		return true;
	}

	if (normalized.includes(':')) {
		return isBlockedIpv6(normalized);
	}

	if (/^\d+$/u.test(normalized)) {
		return true;
	}

	if (normalized.includes('.')) {
		const canonical = parseCanonicalDottedDecimal(normalized);

		if (canonical) {
			return isBlockedIpv4Octets(canonical);
		}

		if (/^[0-9a-fx.]+$/iu.test(normalized)) {
			return true;
		}
	}

	return false;
}

function productionSafeOutboundOptions<
	T extends {
		allowHttp?: boolean;
		resolveDns?: boolean;
		production?: boolean;
		allowPrivate?: boolean;
	},
>(options: T): T {
	if (!(options.production ?? isProductionEnv())) {
		return options;
	}

	return { ...options, allowPrivate: false, resolveDns: true };
}

function assertSafeOutboundUrl(
	rawUrl: string,
	options: { allowHttp?: boolean; production?: boolean; allowPrivate?: boolean } = {},
): URL {
	const resolved = productionSafeOutboundOptions(options);

	let parsed: URL;

	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new BadRequestError('Webhook URL is invalid.');
	}

	if (parsed.protocol !== 'https:' && !(resolved.allowHttp && parsed.protocol === 'http:')) {
		throw new BadRequestError('Webhook URL must use HTTPS.');
	}

	if (parsed.username || parsed.password) {
		throw new BadRequestError('Webhook URL must not include credentials.');
	}

	if (!resolved.allowPrivate && isBlockedHostname(parsed.hostname)) {
		throw new BadRequestError('Webhook URL targets a blocked host.');
	}

	return parsed;
}

function isBlockedIpAddress(address: string): boolean {
	return isBlockedHostname(address.trim().toLowerCase());
}

function isLiteralIpHostname(hostname: string): boolean {
	return parseCanonicalDottedDecimal(hostname) !== null || expandIpv6(hostname) !== null;
}

function pinUrlToAddress(url: URL, address: string): URL {
	const pinned = new URL(url.toString());

	const ipv6 = expandIpv6(address.replace(/^\[|\]$/gu, ''));

	pinned.hostname = ipv6 ? `[${address.replace(/^\[|\]$/gu, '')}]` : address;

	return pinned;
}

type DnsLookup = (
	hostname: string,
	options: { all: true; verbatim: true },
) => Promise<DnsLookupResult[]>;

interface SafeOutboundOptions {
	allowHttp?: boolean;
	resolveDns?: boolean;
	production?: boolean;
	allowPrivate?: boolean;
	/** Resolver captured by this caller; results still pass the complete address policy. */
	lookup?: DnsLookup;
}

interface ResolvedOutboundUrl {
	url: URL;
	addresses: string[];
}

async function resolveSafeOutboundTarget(
	rawUrl: string,
	options: SafeOutboundOptions = {},
): Promise<ResolvedOutboundUrl> {
	const resolvedOptions = productionSafeOutboundOptions(options);

	const parsed = assertSafeOutboundUrl(rawUrl, resolvedOptions);

	if (resolvedOptions.resolveDns === false || resolvedOptions.allowPrivate) {
		return { url: parsed, addresses: [] };
	}

	const hostname = parsed.hostname.trim().toLowerCase();

	if (isLiteralIpHostname(hostname)) {
		return { url: parsed, addresses: [hostname] };
	}

	let results: DnsLookupResult[];

	try {
		const lookup: DnsLookup = resolvedOptions.lookup ?? dnsLookupImpl;

		results = await lookup(hostname, {
			all: true,
			verbatim: true,
		});
	} catch {
		throw new BadRequestError('Webhook URL targets a blocked host.');
	}

	if (results.length === 0 || results.some((result) => isBlockedIpAddress(result.address))) {
		throw new BadRequestError('Webhook URL targets a blocked host.');
	}

	return { url: parsed, addresses: results.map((result) => result.address) };
}

async function assertSafeOutboundUrlResolved(
	rawUrl: string,
	options: SafeOutboundOptions = {},
): Promise<URL> {
	return (await resolveSafeOutboundTarget(rawUrl, options)).url;
}

export type { DnsLookup, ResolvedOutboundUrl, SafeOutboundOptions };
export {
	assertSafeOutboundUrl,
	assertSafeOutboundUrlResolved,
	isBlockedHostname,
	isBlockedIpAddress,
	pinUrlToAddress,
	resolveSafeOutboundTarget,
};
