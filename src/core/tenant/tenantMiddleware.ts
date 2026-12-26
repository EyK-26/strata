import { BadRequestError, ForbiddenError } from '../errors/http';

import type { TenantContext } from './tenantContext';

const DEFAULT_TENANT: TenantContext = {
	id: 1,
	slug: 'default',
};

type TenantResolver = (id: number) => Promise<TenantContext | null>;

/** Canonical tenant IDs only: `2abc`, `0`, `-1`, `1e1` and `02` are refused, never read as
 * another tenant or ignored in favour of the default tenant. */
function tenantHeader(request: Request) {
	const value = request.headers.get('x-tenant-id')?.trim();

	const present = value !== undefined && value.length > 0;

	const id = present && /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;

	const assertCanonical = () => {
		if (present && !Number.isSafeInteger(id)) {
			throw new BadRequestError(
				'Invalid x-tenant-id header. Expected a positive integer tenant ID.',
			);
		}
	};

	return { present, id, assertCanonical };
}

type DevelopmentHeaders = Readonly<{ production: boolean; allowDevHeaders: boolean }>;

/** Whether the request names its tenant with the development header, ahead of its host. */
function namesDevelopmentTenant(request: Request, config: DevelopmentHeaders): boolean {
	return !config.production && config.allowDevHeaders && tenantHeader(request).present;
}

/**
 * The tenant of a request, whoever sends it: outside production the development header's, or
 * the approved host's, or the default one.
 */
async function resolveHostTenant(
	request: Request,
	config: { readonly production: boolean; readonly allowDevHeaders: boolean },
	resolver: TenantResolver,
	selectPublicTenant?: (request: Request) => Promise<number>,
): Promise<TenantContext> {
	const header = tenantHeader(request);

	const devHeaders = !config.production && config.allowDevHeaders;

	if (devHeaders) {
		header.assertCanonical();
	}

	const tenantId =
		devHeaders && header.present
			? header.id
			: selectPublicTenant
				? await selectPublicTenant(request)
				: DEFAULT_TENANT.id;

	if (config.production && !selectPublicTenant) {
		throw new ForbiddenError('Public tenant host resolver is required.');
	}

	const guestTenant = await resolver(tenantId);

	if (selectPublicTenant && !guestTenant) {
		throw new ForbiddenError('Tenant not found.');
	}

	if (guestTenant) {
		return guestTenant;
	}

	if (!config.production && !header.present && tenantId === DEFAULT_TENANT.id) {
		throw new ForbiddenError(
			'Default workspace is unavailable. Run bun strata migrate locally or bun strata migrate --test for the test database.',
		);
	}

	throw new ForbiddenError('Tenant not found.');
}

export type { PublicTenancyOptions } from './publicTenantHost';
export { normalizeTenantHostname } from './publicTenantHost';
export type { TenantResolver };
export { DEFAULT_TENANT, namesDevelopmentTenant, resolveHostTenant };
