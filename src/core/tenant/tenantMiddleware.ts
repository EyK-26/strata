import { createHash } from 'node:crypto';

import { resolveUserId } from '@getstrata/core/auth/accessControl';
import { BadRequestError, ForbiddenError } from '@getstrata/core/errors/http';

import type { AuthUser, CredentialSource } from '../auth/authContext';

import { createPublicTenantSelector, type PublicTenancyOptions } from './publicTenantHost';
import { runWithTenant, type TenantContext } from './tenantContext';

const DEFAULT_TENANT: TenantContext = {
	id: 1,
	slug: 'default',
};

function auditChecksum(payload: Record<string, unknown>): string {
	return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

type TenantResolver = (id: number) => Promise<TenantContext | null>;

interface TenantMiddlewareOptions {
	/** Load trusted application metadata after the framework selects the tenant ID. */
	resolveTenant: TenantResolver;
	userTenantId(userId: number): Promise<number>;
	auth: { user: AuthUser | null; credentialSource: CredentialSource };
	config: { enabled: boolean; production: boolean; allowDevHeaders: boolean };
	publicTenancy?: PublicTenancyOptions;
}

async function resolveTenantForRequest(
	request: Request,
	options: TenantMiddlewareOptions,
	resolver: TenantResolver,
	selectPublicTenant?: (request: Request) => Promise<number>,
): Promise<TenantContext> {
	const hostTenantId = selectPublicTenant ? await selectPublicTenant(request) : null;

	const user = options.auth.user;

	const headerValue = request.headers.get('x-tenant-id')?.trim();

	const headerPresent = headerValue !== undefined && headerValue.length > 0;

	// Canonical tenant IDs only: `2abc`, `0`, `-1`, `1e1` and `02` are refused, never read as
	// another tenant or ignored in favour of the default tenant.
	const parsedHeader =
		headerPresent && /^[1-9]\d*$/.test(headerValue) ? Number(headerValue) : Number.NaN;

	const assertCanonicalHeader = () => {
		if (headerPresent && !Number.isSafeInteger(parsedHeader)) {
			throw new BadRequestError(
				'Invalid x-tenant-id header. Expected a positive integer tenant ID.',
			);
		}
	};

	// GuestGuard identities are development principals, not persisted account rows.
	if (user && options.auth.credentialSource !== 'guest') {
		assertCanonicalHeader();

		const userId = resolveUserId(user);

		const userTenantId = await options.userTenantId(userId);

		if (headerPresent && parsedHeader !== userTenantId) {
			throw new ForbiddenError('Tenant header does not match your account.');
		}

		const accountTenant = await resolver(userTenantId);

		if (accountTenant) {
			return accountTenant;
		}

		throw new ForbiddenError('Tenant not found.');
	}

	const devHeaders =
		hostTenantId === null && !options.config.production && options.config.allowDevHeaders;

	if (devHeaders) {
		assertCanonicalHeader();
	}

	const tenantId =
		hostTenantId !== null
			? hostTenantId
			: devHeaders && headerPresent
				? parsedHeader
				: DEFAULT_TENANT.id;

	if (options.config.production && !selectPublicTenant) {
		throw new ForbiddenError('Public tenant host resolver is required.');
	}

	const guestTenant = await resolver(tenantId);

	if (selectPublicTenant && !guestTenant) {
		throw new ForbiddenError('Tenant not found.');
	}

	if (guestTenant) {
		return guestTenant;
	}

	if (!options.config.production && !headerPresent && tenantId === DEFAULT_TENANT.id) {
		throw new ForbiddenError(
			'Default workspace is unavailable. Run bun strata migrate locally or bun strata migrate --test for the test database.',
		);
	}

	throw new ForbiddenError('Tenant not found.');
}

function createTenantMiddleware(options: TenantMiddlewareOptions) {
	const selectPublicTenant = options.publicTenancy
		? createPublicTenantSelector(options.publicTenancy)
		: undefined;

	return async (request: Request, next: () => Promise<Response>) => {
		const tenant = !options.config.enabled
			? DEFAULT_TENANT
			: await resolveTenantForRequest(
					request,
					options,
					async (id) => {
						const value = await options.resolveTenant(id);

						if (!value) {
							throw new ForbiddenError('Tenant not found.');
						}

						if (value.id !== id) {
							throw new Error('Tenant resolver returned a different tenant identity.');
						}

						return value;
					},
					selectPublicTenant,
				);

		return await runWithTenant(tenant, next);
	};
}

export type { PublicTenancyOptions } from './publicTenantHost';
export { normalizeTenantHostname } from './publicTenantHost';
export type { TenantMiddlewareOptions, TenantResolver };
export { auditChecksum, createTenantMiddleware, DEFAULT_TENANT, resolveTenantForRequest };
