import type { AuthUser } from '#core/auth/authContext';
import {
	bindRecord,
	prepareModelAuthorization,
	type RecordBinding,
	type RouteModelAuthorization,
} from '#core/http/securedRouteModelBinding';

interface Scope {
	readonly auth: { resolve(request?: Request): Promise<AuthUser | null> };
	readonly database: object;
}

/** What a kernel decides for its record routes, and who calls. */
export interface RecordPorts {
	readonly auth: Scope['auth'];
	readonly authorize: RecordBinding<Request, unknown, Scope>['authorize'];
	readonly etagEnabled: boolean;
}

/** A record route without a kernel: every request has the caller `ports` names. */
export function bindTestRecord<Bound extends Request & { readonly params: object }, Model>(
	{
		authorization,
		...binding
	}: Pick<RecordBinding<Bound, Model, Scope>, 'param' | 'find'> & {
		readonly authorization: RouteModelAuthorization;
	},
	handler: Parameters<typeof bindRecord<Bound, Model, Scope>>[1],
	{ auth, authorize, etagEnabled }: RecordPorts,
) {
	const bound = bindRecord<Bound, Model, Scope>(
		{
			...binding,
			authorization: prepareModelAuthorization(authorization),
			authorize,
			conditional: etagEnabled,
		},
		handler,
	);

	return (request: Bound) => bound(request, { auth, database: {} });
}
