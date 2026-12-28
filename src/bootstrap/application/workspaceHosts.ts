/** Which workspace a hostname serves: `workspaces` of `defineApplication`, or workspace 1. */

import { isIP } from 'node:net';

import type { PersistenceInvocation } from '#core/contracts/persistence';
import {
	normalizeWorkspaceHostname,
	type WorkspaceSelection,
} from '#core/workspace/publicWorkspaceHost';

import { isWorkspaceSlug } from '../workspaceCommands';

import type { ApplicationWorkspaces } from './definition';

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

	const hostname = normalizeWorkspaceHostname(new URL(appUrl).host);

	if (subdomains && isIP(hostname.replace(/^\[|\]$/g, ''))) {
		throw new TypeError(
			'workspaces.subdomains needs a domain name in APP_URL, such as http://localhost:3000.',
		);
	}

	return hostname;
}

/** The workspaces served on subdomains, over the hosts the application maps itself. */
function subdomainSelection(
	domain: string,
	workspaceBySlug: (slug: string) => Promise<number | null>,
	configured: WorkspaceSelection | undefined,
): WorkspaceSelection {
	return Object.freeze({
		subdomains: true,
		async resolveWorkspaceId(host: string) {
			const mapped = configured ? await configured.resolveWorkspaceId(host) : null;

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
export function createWorkspaceHosts({
	hostname,
	workspaces = {},
	environment,
	invoke,
}: {
	/** What `resolveApplicationHostname` returned. */
	readonly hostname: string | undefined;
	readonly workspaces?: ApplicationWorkspaces;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly invoke: PersistenceInvocation;
}): WorkspaceSelection | undefined {
	const { publicHost, subdomains } = workspaces;

	// The runtime login cannot read `workspaces`, so a slug is looked up as an id is.
	const workspaceBySlug = async (slug: string) => {
		const [workspace] = await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'workspace.resolve' } },
			({ database }) =>
				database.execute<{ id: number }>({
					text: 'SELECT id FROM workspaces WHERE slug = $1',
					params: [slug],
				}),
		);

		return workspace?.id ?? null;
	};

	return resolveWorkspaceSelection(
		hostname,
		publicHost && {
			resolveWorkspaceId: (host: string) => publicHost(host, { environment, invoke }),
		},
		subdomains === true ? workspaceBySlug : undefined,
	);
}

export function resolveWorkspaceSelection(
	hostname: string | undefined,
	configured?: WorkspaceSelection,
	workspaceBySlug?: (slug: string) => Promise<number | null>,
): WorkspaceSelection | undefined {
	if (hostname === undefined) {
		return configured;
	}

	if (workspaceBySlug) {
		return subdomainSelection(hostname, workspaceBySlug, configured);
	}

	return (
		configured ??
		Object.freeze({
			resolveWorkspaceId: async (host: string) => (host === hostname ? 1 : null),
		})
	);
}
