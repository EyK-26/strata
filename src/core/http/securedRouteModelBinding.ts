import type { AuthUser } from '../auth/authContext';
import type { AuthReader } from '../auth/authReader';
import { type CheckedRecordPolicy, isCheckedRecordPolicy } from '../auth/policy';
import { Model } from '../database/model';
import { isLockedModel, withLockedModel } from '../database/modelPersistence';
import type { TransactionSession } from '../database/session';
import {
	BadRequestError,
	concealableRefusal,
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '../errors/http';

import {
	applyConditionalGet,
	assertIfMatch,
	etagFromModel,
	ifMatchSatisfied,
	ifNoneMatchSatisfied,
} from './etag';
import { currentRequestMeta } from './requestMetaContext';
import type { RouteRequest } from './route';
import { parsePositiveIntParam } from './validation';

type RouteModelAuthorization<Model = unknown> = (
	| { resource: string; action: 'view' | 'update' | 'delete' }
	| CheckedRecordPolicy<Model>
	/** A read any visitor of the route may make of any row: no policy is asked. */
	| { open: true; action: 'view' }
) & {
	readonly requireIfMatch?: boolean;
	/** Set false when a request does not act on the bound record: its validators are ignored. */
	readonly precondition?: boolean;
	/** A denied record looks missing by default. Set false to expose a 403. */
	readonly conceal?: boolean;
	/** Opt in to a strong row tag for a stable row-only view, or disable conditional reads. */
	readonly etag?: boolean;
};

type ModelResponsePolicy = Pick<RouteModelAuthorization, 'action' | 'etag' | 'requireIfMatch'>;

/** Every write to a bound record is checked against the validators the client sends. */
function checksModelPrecondition(method: string): boolean {
	return !['GET', 'HEAD', 'OPTIONS'].includes(method);
}

function mayApplyModelEtag(authorization: ModelResponsePolicy, method: string): boolean {
	return authorization.etag === true && (method === 'GET' || method === 'HEAD');
}

interface RouteModelBindingPorts {
	readonly auth: Pick<AuthReader, 'resolve'>;
	readonly authorize: (
		resource: string,
		action: string,
		user: AuthUser | null,
		model: unknown,
	) => void | Promise<void>;
	readonly etagEnabled: boolean;
}

function snapshotPorts(ports: RouteModelBindingPorts): RouteModelBindingPorts {
	const auth = ports?.auth,
		resolve = auth?.resolve,
		authorize = ports?.authorize,
		etagEnabled = ports?.etagEnabled;

	if (
		typeof resolve !== 'function' ||
		typeof authorize !== 'function' ||
		typeof etagEnabled !== 'boolean'
	) {
		throw new TypeError(
			'Secured model binding requires explicit auth, authorization and ETag policy.',
		);
	}

	return Object.freeze({
		auth: Object.freeze({ resolve: (request?: Request) => resolve.call(auth, request) }),
		authorize: (...args: Parameters<RouteModelBindingPorts['authorize']>) =>
			authorize.call(ports, ...args),
		etagEnabled,
	});
}

function enforceWritePrecondition(
	request: Request,
	model: unknown,
	authorization: ModelResponsePolicy,
): boolean {
	if (!checksModelPrecondition(request.method)) {
		return false;
	}

	const required = authorization.requireIfMatch === true;

	const hasCondition = request.headers.has('if-match') || request.headers.has('if-none-match');

	if (required || hasCondition) {
		const tag = etagFromModel(model);

		assertIfMatch(request, tag, { required });

		if (ifNoneMatchSatisfied(request, tag)) {
			throw new PreconditionFailedError('Resource ETag matches If-None-Match.');
		}
	}

	return hasCondition;
}

function modelId(value: string, field: string): number {
	try {
		return parsePositiveIntParam(value, field);
	} catch (error) {
		if (error instanceof ValidationError && currentRequestMeta().errorFormat === 'web') {
			throw new NotFoundError();
		}

		throw error;
	}
}

function requireResolvedModel<TModel>(model: TModel): NonNullable<TModel> {
	if (model == null) {
		throw new NotFoundError();
	}

	return model;
}

type BoundHandler<TRequest extends Request, TModel> = (
	request: TRequest,
	model: NonNullable<TModel>,
	database?: TransactionSession,
) => Response | Promise<Response>;

type BoundLookup<TKey, TRequest extends Request, TModel> = (
	key: TKey,
	request: TRequest,
	database?: TransactionSession,
) => Promise<TModel>;

function isReboundModel<M extends object>(original: M, rebound: object): rebound is M {
	return original.constructor === rebound.constructor;
}

async function authorizeBoundModel(
	request: Request,
	model: unknown,
	authorization: RouteModelAuthorization<never>,
	ports: RouteModelBindingPorts,
) {
	if ('open' in authorization) {
		return;
	}

	const user = await ports.auth.resolve(request);

	try {
		await ports.authorize(authorization.resource, authorization.action, user, model);
	} catch (error) {
		// Someone who only has to set up their account is told so, not that the record is missing.
		if (authorization.conceal && concealableRefusal(error)) {
			throw new NotFoundError();
		}

		throw error;
	}
}

function securedBindRouteModel<
	TParams extends Record<string, string>,
	TModel,
	TParam extends keyof TParams & string,
>(
	param: TParam,
	resolver: BoundLookup<number, RouteRequest<TParams>, TModel>,
	authorization: RouteModelAuthorization<NoInfer<NonNullable<TModel>>>,
	handler: BoundHandler<RouteRequest<TParams>, TModel>,
	ports: RouteModelBindingPorts,
): (request: RouteRequest<TParams>) => Promise<Response> {
	return bindResolvedModel<RouteRequest<TParams>, TModel>(
		(request, database) =>
			resolver(modelId(String(request.params[param]), String(param)), request, database),
		authorization,
		handler,
		ports,
	);
}

function securedBindRouteModelByKey<
	TParams extends Record<string, string>,
	TModel,
	TParam extends keyof TParams & string,
>(
	param: TParam,
	resolver: BoundLookup<string, RouteRequest<TParams>, TModel>,
	authorization: RouteModelAuthorization<NoInfer<NonNullable<TModel>>>,
	handler: BoundHandler<RouteRequest<TParams>, TModel>,
	ports: RouteModelBindingPorts,
): (request: RouteRequest<TParams>) => Promise<Response> {
	return bindResolvedModel<RouteRequest<TParams>, TModel>(
		(request, database) => {
			const key = String(request.params[param] ?? '').trim();

			if (!key) {
				throw new BadRequestError(`Missing route parameter "${String(param)}".`);
			}

			return resolver(key, request, database);
		},
		authorization,
		handler,
		ports,
	);
}

function prepareModelAuthorization<TModel>(
	authorization: RouteModelAuthorization<TModel>,
): RouteModelAuthorization<TModel> {
	if (
		!isCheckedRecordPolicy(authorization) &&
		!['view', 'update', 'delete'].includes(authorization.action)
	) {
		throw new TypeError('Custom model authorization actions must come from recordPolicy().');
	}

	return Object.freeze({ ...authorization, conceal: authorization.conceal !== false });
}

function bindResolvedModel<TRequest extends Request, TModel>(
	resolver: (request: TRequest, database?: TransactionSession) => Promise<TModel>,
	authorization: RouteModelAuthorization<NoInfer<NonNullable<TModel>>>,
	handler: BoundHandler<TRequest, TModel>,
	ports: RouteModelBindingPorts,
) {
	const selected = snapshotPorts(ports);

	authorization = prepareModelAuthorization(authorization);

	return async (request: TRequest): Promise<Response> => {
		const model = requireResolvedModel<TModel>(await resolver(request));

		await authorizeBoundModel(request, model, authorization, selected);

		if (
			selected.etagEnabled &&
			enforceWritePrecondition(request, model, authorization) &&
			model instanceof Model
		) {
			const conflict = () => new PreconditionFailedError('Resource changed before the write.');

			return withLockedModel(
				model,
				async (locked, database, latest) => {
					if (latest) {
						const tag = etagFromModel(latest);

						if (
							(request.headers.has('if-match') && !ifMatchSatisfied(request, tag)) ||
							ifNoneMatchSatisfied(request, tag)
						) {
							throw conflict();
						}

						const refreshed = await resolver(request, database);

						if (!(refreshed instanceof Model) || !isLockedModel(locked, refreshed, latest)) {
							throw conflict();
						}

						await authorizeBoundModel(request, refreshed, authorization, selected);
						enforceWritePrecondition(request, refreshed, authorization);

						return handler(request, refreshed, database);
					}

					if (!isReboundModel(model, locked)) {
						throw new TypeError('Locked model does not match the authorized model class.');
					}

					return handler(request, locked, database);
				},
				conflict,
			);
		}

		const response = await handler(request, model);

		if (
			selected.etagEnabled &&
			authorization.etag !== false &&
			response.status === 200 &&
			(request.method === 'GET' || request.method === 'HEAD')
		) {
			const etag =
				response.headers.get('etag') ?? (authorization.etag === true ? etagFromModel(model) : null);

			if (etag !== null) {
				return applyConditionalGet(request, response, etag);
			}
		}

		return response;
	};
}

export type { RouteModelAuthorization, RouteModelBindingPorts };
export {
	checksModelPrecondition,
	mayApplyModelEtag,
	prepareModelAuthorization,
	securedBindRouteModel,
	securedBindRouteModelByKey,
};
