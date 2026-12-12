import { BlockList, isIP } from 'node:net';

import { defineEnvSchema, resolveEnv } from '@getstrata/core/config/envSchema';

type EnvRecord = Readonly<Record<string, string | undefined>>;

interface ProxyTrustOptions {
	/** Proxy addresses or CIDR ranges (at most 128) whose forwarded headers are believed. */
	readonly proxies?: readonly string[];
	/** Or: the number of proxies in front of the app, for proxies without stable addresses. */
	readonly hops?: number;
	/**
	 * Believe X-Forwarded-Host from a listed proxy. Only for proxies that overwrite or strip
	 * the header: many load balancers pass a client's X-Forwarded-Host through unchanged.
	 */
	readonly forwardedHost?: boolean;
}

/**
 * Which proxies the application believes. The client address is the first address, walking
 * X-Forwarded-For from the socket peer leftwards, that is not a trusted proxy: entries a
 * client wrote itself sit to the left of every trusted hop and are never reached.
 */
interface ProxyTrust {
	readonly proxies: readonly string[];
	readonly hops: number;
	readonly forwardedHost: boolean;
	/** Whether X-Forwarded-Host from this socket peer names the requested host. */
	trustsForwardedHost(peer: string | null | undefined): boolean;
	clientAddress(forwardedFor: string | null, peer: string | null | undefined): string | null;
}

const MAX_PROXIES = 128;

const MAX_HOPS = 16;

/** A bare address, with IPv4-mapped IPv6 written as IPv4; undefined for anything else. */
function normalizeAddress(raw: string): string | undefined {
	let address = raw.trim();

	const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(address);

	if (bracketed?.[1]) {
		address = bracketed[1];
	} else if (/^[\d.]+:\d+$/.test(address)) {
		address = address.slice(0, address.lastIndexOf(':'));
	}

	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);

	if (mapped?.[1]) {
		address = mapped[1];
	}

	return isIP(address) ? address : undefined;
}

function proxyList(entries: readonly string[]): BlockList {
	if (entries.length > MAX_PROXIES) {
		throw new Error(`At most ${MAX_PROXIES} trusted proxies can be listed.`);
	}

	const list = new BlockList();

	for (const entry of entries) {
		const [base = '', prefix, ...rest] = entry.trim().split('/');

		const version = isIP(base);

		const bits = prefix === undefined ? (version === 6 ? 128 : 32) : Number(prefix);

		// A /0 range trusts every address, which would let any client name itself.
		if (
			!version ||
			rest.length > 0 ||
			(prefix !== undefined && !/^\d{1,3}$/.test(prefix)) ||
			bits < 1 ||
			bits > (version === 6 ? 128 : 32)
		) {
			throw new Error(`Invalid trusted proxy "${entry}": use an IP address or CIDR range.`);
		}

		list.addSubnet(base, bits, version === 6 ? 'ipv6' : 'ipv4');
	}

	return list;
}

function createProxyTrust(options: ProxyTrustOptions = {}): ProxyTrust {
	const proxies = Object.freeze([...(options.proxies ?? [])]);

	const hops = options.hops ?? 0;

	if (!Number.isSafeInteger(hops) || hops < 0 || hops > MAX_HOPS) {
		throw new Error(`Trusted proxy hops must be an integer from 0 to ${MAX_HOPS}.`);
	}

	if (proxies.length > 0 && hops > 0) {
		throw new Error('Configure trusted proxies by address or by hop count, not both.');
	}

	const forwardedHost = options.forwardedHost === true;

	// A hop count does not prove the peer is a proxy, so it can never vouch for a host.
	if (forwardedHost && proxies.length === 0) {
		throw new Error('Trusting X-Forwarded-Host requires trusted proxy addresses.');
	}

	const list = proxyList(proxies);

	const listed = (address: string) => list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

	return Object.freeze({
		proxies,
		hops,
		forwardedHost,
		trustsForwardedHost(peer: string | null | undefined): boolean {
			const address = forwardedHost && peer ? normalizeAddress(peer) : undefined;

			return address !== undefined && listed(address);
		},
		clientAddress(forwardedFor: string | null, peer: string | null | undefined): string | null {
			let current = peer ? (normalizeAddress(peer) ?? peer) : null;

			if (current === null || (proxies.length === 0 && hops === 0)) {
				return current;
			}

			const chain = (forwardedFor ?? '').split(',');

			for (let step = 0; chain.length > 0; step += 1) {
				const trusted = hops > 0 ? step < hops : listed(current);

				if (!trusted) {
					break;
				}

				// A malformed hop cannot be a client identity; the last trusted address stands.
				const next = normalizeAddress(chain.pop() ?? '');

				if (next === undefined) {
					break;
				}

				current = next;
			}

			return current;
		},
	});
}

/** No proxy is trusted: the client is the socket peer and forwarded headers are ignored. */
const NO_PROXY_TRUST = createProxyTrust();

/**
 * `TRUSTED_PROXIES` (comma-separated addresses or CIDR ranges) or `TRUSTED_PROXY_HOPS`, and
 * `TRUST_FORWARDED_HOST=true` to also believe a listed proxy's X-Forwarded-Host. The removed
 * `TRUST_FORWARDED_FOR=true` believed any X-Forwarded-For; it now stops startup until one of
 * the two says which proxies to believe.
 */
/** The typed proxy variables the framework reads. TRUSTED_PROXIES is a free-form list. */
const proxyTrustEnvSchema = defineEnvSchema({
	TRUSTED_PROXY_HOPS: { integer: true, minimum: 0, maximum: MAX_HOPS, default: '0' },
	TRUST_FORWARDED_HOST: { boolean: true, default: 'false' },
});

function proxyTrustFromEnvironment(env: EnvRecord): ProxyTrust {
	const proxies = (env.TRUSTED_PROXIES ?? '')
		.split(',')
		.map((entry) => entry.trim())
		.filter(Boolean);

	const values = resolveEnv(proxyTrustEnvSchema, env);

	if (
		env.TRUST_FORWARDED_FOR?.trim() === 'true' &&
		proxies.length === 0 &&
		values.TRUSTED_PROXY_HOPS === 0
	) {
		throw new Error(
			'TRUST_FORWARDED_FOR was removed. Set TRUSTED_PROXIES to your proxy addresses or CIDR ranges, or TRUSTED_PROXY_HOPS to the number of proxies in front of the app.',
		);
	}

	return createProxyTrust({
		proxies,
		hops: values.TRUSTED_PROXY_HOPS,
		forwardedHost: values.TRUST_FORWARDED_HOST,
	});
}

export type { ProxyTrust, ProxyTrustOptions };
export { createProxyTrust, NO_PROXY_TRUST, proxyTrustEnvSchema, proxyTrustFromEnvironment };
