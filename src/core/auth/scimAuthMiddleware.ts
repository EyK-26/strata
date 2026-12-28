import type { DatabaseSession } from '../database/session';
import type { AuthEvents } from '../security/securityEvents';
import type { WorkspaceContext } from '../workspace/workspaceContext';

interface ScimAuthenticationOptions {
	readonly resolveToken: (token: string) => number | null;
	readonly resolveWorkspace: (
		database: DatabaseSession,
		id: number,
	) => Promise<WorkspaceContext | null>;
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
	const { resolveToken, resolveWorkspace, authEvents } = options;

	const deny = (detail: string): Response => {
		authEvents?.record('provisioning', 'denied', 'scim');

		return jsonScimError(detail, 401, { 'WWW-Authenticate': 'Bearer' });
	};

	return async (
		request: Request,
		database: DatabaseSession,
	): Promise<WorkspaceContext | Response> => {
		const authorization = readScimBearer(request);

		if (!authorization) {
			return deny('SCIM bearer token required.');
		}

		const workspaceId = resolveToken(authorization);

		if (workspaceId === null) {
			return deny('Invalid SCIM bearer token.');
		}

		const workspace = await resolveWorkspace(database, workspaceId);

		if (!workspace) {
			return deny('SCIM workspace not found.');
		}

		if (workspace.id !== workspaceId) {
			throw new Error('SCIM workspace resolver returned a different identity.');
		}

		return workspace;
	};
}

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
