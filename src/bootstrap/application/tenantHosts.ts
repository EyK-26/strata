/** Which workspace a hostname serves: `tenants` of `defineApplication`, or workspace 1. */

import { isIP } from 'node:net';

import type { PersistenceInvocation } from '#core/contracts/persistence';
import { normalizeTenantHostname, type PublicTenancyOptions } from '#core/tenant/publicTenantHost';

import { isWorkspaceSlug } from '../workspaceCommands';

import type { ApplicationTenants } from './definition';

/**
 * The hostname of APP_URL where it decides which workspace a request is for: in production, and
 * where the workspaces are its subdomains. Refuses one that cannot.
 */
export function resolveApplicationHostname(
	appUrl: string,
	{ production, subdomains }: { readonly production: boolean; readonly subdomains: boolean },
): string | undefined {
	if (!production && !subdomains) {
		return undefined;
	}

	const hostname = normalizeTenantHostname(new URL(appUrl).host);

	if (subdomains && isIP(hostname.replace(/^\[|\]$/g, ''))) {
		throw new TypeError(
			'tenants.subdomains needs a domain name in APP_URL, such as http://localhost:3000.',
		);
	}

	return hostname;
}

/** The workspaces served on subdomains, over the hosts the application maps itself. */
function subdomainTenancy(
	domain: string,
	workspaceBySlug: (slug: string) => Promise<number | null>,
	configured: PublicTenancyOptions | undefined,
): PublicTenancyOptions {
	return Object.freeze({
		subdomains: true,
		async resolveTenantId(host: string) {
			const mapped = configured ? await configured.resolveTenantId(host) : null;

			if (mapped !== null) {
				return mapped;
			}

			if (host === domain) {
				return 1;
			}

			const label = host.endsWith(`.${domain}`) ? host.slice(0, -domain.length - 1) : '';

			return isWorkspaceSlug(label) ? workspaceBySlug(label) : null;
		},
	});
}

/** The hosts of one boot; `invoke` reads the workspaces of a request. */
export function createTenantHosts({
	hostname,
	tenants = {},
	environment,
	invoke,
}: {
	/** What `resolveApplicationHostname` returned. */
	readonly hostname: string | undefined;
	readonly tenants?: ApplicationTenants;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
}): PublicTenancyOptions | undefined {
	const { publicHost, subdomains } = tenants;

	// The runtime login cannot read `tenant`, so a slug is looked up as an id is.
	const workspaceBySlug = async (slug: string) => {
		const [workspace] = await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'tenant.resolve' } },
			({ database }) =>
				database.execute<{ id: number }>({
					text: 'SELECT id FROM tenant WHERE slug = $1',
					params: [slug],
				}),
		);

		return workspace?.id ?? null;
	};

	return resolveApplicationPublicTenancy(
		hostname,
		publicHost && {
			resolveTenantId: (host: string) => publicHost(host, { environment, invoke }),
		},
		subdomains === true ? workspaceBySlug : undefined,
	);
}

export function resolveApplicationPublicTenancy(
	hostname: string | undefined,
	configured?: PublicTenancyOptions,
	workspaceBySlug?: (slug: string) => Promise<number | null>,
): PublicTenancyOptions | undefined {
	if (hostname === undefined) {
		return configured;
	}

	if (workspaceBySlug) {
		return subdomainTenancy(hostname, workspaceBySlug, configured);
	}

	return (
		configured ??
		Object.freeze({
			resolveTenantId: async (host: string) => (host === hostname ? 1 : null),
		})
	);
}
