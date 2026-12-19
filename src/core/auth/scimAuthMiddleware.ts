import type { DatabaseSession } from '../database/session';
import type { AuthEvents } from '../security/securityEvents';
import type { TenantContext } from '../tenant/tenantContext';

export interface ScimAuthenticationOptions {
	readonly resolveToken: (token: string) => number | null;
	readonly resolveTenant: (database: DatabaseSession, id: number) => Promise<TenantContext | null>;
	/** Receives `auth.provisioning` denied events for refused SCIM credentials. */
	readonly authEvents?: Pick<AuthEvents, 'record'>;
}

export function readScimBearer(request: Request): string | undefined {
	return (
		request.headers
			.get('Authorization')
			?.match(/^Bearer[\t ]+(.+)$/i)?.[1]
			?.trim() || undefined
	);
}

export function createScimAuthenticator(options: ScimAuthenticationOptions) {
	const { resolveToken, resolveTenant, authEvents } = options;

	const deny = (detail: string): Response => {
		authEvents?.record('provisioning', 'denied', 'scim');

		return jsonScimError(detail, 401, { 'WWW-Authenticate': 'Bearer' });
	};

	return async (request: Request, database: DatabaseSession): Promise<TenantContext | Response> => {
		const authorization = readScimBearer(request);

		if (!authorization) {
			return deny('SCIM bearer token required.');
		}

		const tenantId = resolveToken(authorization);

		if (tenantId === null) {
			return deny('Invalid SCIM bearer token.');
		}

		const tenant = await resolveTenant(database, tenantId);

		if (!tenant) {
			return deny('SCIM tenant not found.');
		}

		if (tenant.id !== tenantId) {
			throw new Error('SCIM tenant resolver returned a different identity.');
		}

		return tenant;
	};
}

/** Breaking alias: this is an explicit metadata authenticator, not a next()-based transaction wrapper. */
export const createScimAuthMiddleware = createScimAuthenticator;

export function jsonScimError(
	detail: string,
	status: number,
	headers?: ConstructorParameters<typeof Headers>[0],
): Response {
	const resultHeaders = new Headers(headers);

	resultHeaders.set('Content-Type', 'application/scim+json');
	resultHeaders.set('Cache-Control', 'no-store');

	return Response.json(
		{ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail, status: String(status) },
		{ status, headers: resultHeaders },
	);
}
