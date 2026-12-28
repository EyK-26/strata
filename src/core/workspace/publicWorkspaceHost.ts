import { isIP } from 'node:net';

import { ForbiddenError } from '../errors/http';
import { currentRequestMeta } from '../http/requestMetaContext';

interface WorkspaceSelection {
	/** Application-owned lookup of approved normalized hostnames; unknown hosts return null. */
	resolveWorkspaceId(hostname: string): Promise<number | null>;
	/** Each workspace is served on the subdomain of the APP_URL host that its slug names. */
	readonly subdomains?: boolean;
}

/** Normalize an HTTP authority for approved-domain storage and lookup, without its port. */
function normalizeWorkspaceHostname(authority: string): string {
	if (!authority || authority !== authority.trim() || /[\s\\/@?#%,]/.test(authority)) {
		throw new ForbiddenError('Invalid workspace hostname.');
	}

	let url: URL;

	try {
		url = new URL(`http://${authority}`);
	} catch {
		throw new ForbiddenError('Invalid workspace hostname.');
	}
	const hostname = url.hostname.toLowerCase().replace(/\.$/, '');

	const ip = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;

	if (
		!isIP(ip) &&
		(hostname.length > 253 ||
			!hostname
				.split('.')
				.every(
					(label) =>
						label.length > 0 &&
						label.length <= 63 &&
						/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
				))
	) {
		throw new ForbiddenError('Invalid workspace hostname.');
	}

	return hostname;
}

/**
 * The host and port the request was sent to. X-Forwarded-Host is believed only from a socket
 * peer listed in `TRUSTED_PROXIES`, which must overwrite the header.
 */
function publicWorkspaceAuthority(request: Request): string {
	const forwarded =
		currentRequestMeta().forwardedHostTrusted === true
			? request.headers.get('x-forwarded-host')
			: null;

	return forwarded ?? request.headers.get('host') ?? new URL(request.url).host;
}

/** The hostname that names the request's workspace. */
function publicWorkspaceHostname(request: Request): string {
	return normalizeWorkspaceHostname(publicWorkspaceAuthority(request));
}

function createWorkspaceSelector(options: WorkspaceSelection) {
	return async (request: Request): Promise<number> => {
		const id = await options.resolveWorkspaceId(publicWorkspaceHostname(request));

		if (id === null) {
			throw new ForbiddenError('Workspace host not found.');
		}

		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new Error('Public workspace resolver returned an invalid identity.');
		}

		return id;
	};
}

export type { WorkspaceSelection };
export {
	createWorkspaceSelector,
	normalizeWorkspaceHostname,
	publicWorkspaceAuthority,
	publicWorkspaceHostname,
};
