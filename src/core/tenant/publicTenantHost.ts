import { isIP } from 'node:net';

import { ForbiddenError } from '@getstrata/core/errors/http';

import { currentRequestMeta } from '../http/requestMetaContext';

interface PublicTenancyOptions {
	/** Application-owned lookup of approved normalized hostnames; unknown hosts return null. */
	resolveTenantId(hostname: string): Promise<number | null>;
}

/** Normalize an HTTP authority for approved-domain storage and lookup, without its port. */
function normalizeTenantHostname(authority: string): string {
	if (!authority || authority !== authority.trim() || /[\s\\/@?#%,]/.test(authority)) {
		throw new ForbiddenError('Invalid tenant hostname.');
	}

	let url: URL;

	try {
		url = new URL(`http://${authority}`);
	} catch {
		throw new ForbiddenError('Invalid tenant hostname.');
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
		throw new ForbiddenError('Invalid tenant hostname.');
	}

	return hostname;
}

/**
 * X-Forwarded-Host is believed only from a socket peer listed in `TRUSTED_PROXIES`, which
 * must overwrite the header; otherwise the Host header names the tenant.
 */
function publicTenantHostname(request: Request): string {
	const forwarded =
		currentRequestMeta().forwardedHostTrusted === true
			? request.headers.get('x-forwarded-host')
			: null;

	return normalizeTenantHostname(
		forwarded ?? request.headers.get('host') ?? new URL(request.url).host,
	);
}

function createPublicTenantSelector(options: PublicTenancyOptions) {
	return async (request: Request): Promise<number> => {
		const id = await options.resolveTenantId(publicTenantHostname(request));

		if (id === null) {
			throw new ForbiddenError('Tenant host not found.');
		}

		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new Error('Public tenant resolver returned an invalid identity.');
		}

		return id;
	};
}

export type { PublicTenancyOptions };
export { createPublicTenantSelector, normalizeTenantHostname, publicTenantHostname };
