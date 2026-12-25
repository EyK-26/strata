import { createHash } from 'node:crypto';

import { BadRequestError, ForbiddenError } from '@getstrata/core/errors/http';

import type { TenantContext } from './tenantContext';

const DEFAULT_TENANT: TenantContext = {
	id: 1,
	slug: 'default',
};

function auditChecksum(payload: Record<string, unknown>): string {
	return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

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

/**
 * The tenant of a request, whoever sends it: the approved host's, or outside production the
 * development header's, or the default one.
 */
async function resolveHostTenant(
	request: Request,
	config: { readonly production: boolean; readonly allowDevHeaders: boolean },
	resolver: TenantResolver,
	selectPublicTenant?: (request: Request) => Promise<number>,
): Promise<TenantContext> {
	const hostTenantId = selectPublicTenant ? await selectPublicTenant(request) : null;

	const header = tenantHeader(request);

	const devHeaders = hostTenantId === null && !config.production && config.allowDevHeaders;

	if (devHeaders) {
		header.assertCanonical();
	}

	const tenantId =
		hostTenantId !== null
			? hostTenantId
			: devHeaders && header.present
				? header.id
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
export { auditChecksum, DEFAULT_TENANT, resolveHostTenant };
