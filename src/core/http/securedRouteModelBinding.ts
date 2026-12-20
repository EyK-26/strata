import type { AuthUser } from '@getstrata/core/auth/authContext';
import type { AuthReader } from '@getstrata/core/auth/authReader';
import {
	type CheckedRecordPolicy,
	isCheckedRecordPolicy,
	PolicyDeniedError,
} from '@getstrata/core/auth/policy';
import {
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	ValidationError,
} from '@getstrata/core/errors/http';

import { applyConditionalGet, assertIfMatch, etagFromModel } from './etag';
import { currentRequestMeta } from './requestMetaContext';
import type { RouteRequest } from './route';
import { parsePositiveIntParam } from './validation';

type RouteModelAuthorization<Model = unknown> = (
	{ resource: string; action: 'view' | 'update' | 'delete' } | CheckedRecordPolicy<Model>
) & {
	readonly requireIfMatch?: boolean;
	/** A denied record looks missing by default. Set false to expose a 403. */
	readonly conceal?: boolean;
	/** Opt in (`true`) or out (`false`) of GET ETags. HTML and composites are off by default. */
	readonly etag?: boolean;
};

type ModelResponsePolicy = Pick<RouteModelAuthorization, 'action' | 'etag' | 'requireIfMatch'>;

function checksModelPrecondition(authorization: ModelResponsePolicy, method: string): boolean {
	return (
		(authorization.requireIfMatch === true ||
			authorization.action === 'update' ||
			authorization.action === 'delete') &&
		!['GET', 'HEAD', 'OPTIONS'].includes(method)
	);
}

function mayApplyModelEtag(authorization: ModelResponsePolicy, method: string): boolean {
	return (
		authorization.etag !== false &&
		(authorization.action === 'view' || authorization.etag === true) &&
		(method === 'GET' || method === 'HEAD')
	);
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
): void {
	if (checksModelPrecondition(authorization, request.method)) {
		assertIfMatch(request, etagFromModel(model), {
			required: authorization.requireIfMatch ?? currentRequestMeta().errorFormat !== 'web',
		});
	}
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

function modelHasIdentity(model: unknown): boolean {
	return (
		!!model &&
		typeof model === 'object' &&
		'id' in model &&
		model.id !== undefined &&
		model.id !== null
	);
}

function shouldApplyViewEtag(
	response: Response,
	model: unknown,
	authorization: ModelResponsePolicy,
): boolean {
	if (authorization.etag === true) {
		return true;
	}

	const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';

	if (contentType.includes('text/html')) {
		return false;
	}

	return modelHasIdentity(model);
}

function requireResolvedModel<TModel>(model: TModel): NonNullable<TModel> {
	if (model == null) {
		throw new NotFoundError();
	}

	return model;
}

async function authorizeBoundModel(
	request: Request,
	model: unknown,
	authorization: Pick<RouteModelAuthorization, 'resource' | 'action' | 'conceal'>,
	ports: RouteModelBindingPorts,
) {
	const user = await ports.auth.resolve(request);

	try {
		await ports.authorize(authorization.resource, authorization.action, user, model);
	} catch (error) {
		if (
			authorization.conceal &&
			(error instanceof PolicyDeniedError || error instanceof ForbiddenError)
		) {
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
	resolver: (id: number, request: RouteRequest<TParams>) => Promise<TModel>,
	authorization: RouteModelAuthorization<NoInfer<NonNullable<TModel>>>,
	handler: (
		request: RouteRequest<TParams>,
		model: NonNullable<TModel>,
	) => Response | Promise<Response>,
	ports: RouteModelBindingPorts,
): (request: RouteRequest<TParams>) => Promise<Response> {
	return bindResolvedModel<RouteRequest<TParams>, TModel>(
		(request) => resolver(modelId(String(request.params[param]), String(param)), request),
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
	resolver: (key: string, request: RouteRequest<TParams>) => Promise<TModel>,
	authorization: RouteModelAuthorization<NoInfer<NonNullable<TModel>>>,
	handler: (
		request: RouteRequest<TParams>,
		model: NonNullable<TModel>,
	) => Response | Promise<Response>,
	ports: RouteModelBindingPorts,
): (request: RouteRequest<TParams>) => Promise<Response> {
	return bindResolvedModel<RouteRequest<TParams>, TModel>(
		(request) => {
			const key = String(request.params[param] ?? '').trim();

			if (!key) {
				throw new BadRequestError(`Missing route parameter "${String(param)}".`);
			}

			return resolver(key, request);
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
	resolver: (request: TRequest) => Promise<TModel>,
	authorization: RouteModelAuthorization<NoInfer<NonNullable<TModel>>>,
	handler: (request: TRequest, model: NonNullable<TModel>) => Response | Promise<Response>,
	ports: RouteModelBindingPorts,
) {
	const selected = snapshotPorts(ports);

	authorization = prepareModelAuthorization(authorization);

	return async (request: TRequest): Promise<Response> => {
		const model = requireResolvedModel<TModel>(await resolver(request));

		await authorizeBoundModel(request, model, authorization, selected);

		if (selected.etagEnabled) {
			enforceWritePrecondition(request, model, authorization);
		}

		const response = await handler(request, model);

		if (
			selected.etagEnabled &&
			mayApplyModelEtag(authorization, request.method) &&
			shouldApplyViewEtag(response, model, authorization)
		) {
			return applyConditionalGet(request, response, etagFromModel(model), {
				etagEnabled: selected.etagEnabled,
			});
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
