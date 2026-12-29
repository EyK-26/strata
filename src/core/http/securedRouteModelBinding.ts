import type { AuthUser } from '../auth/authContext';
import type { AuthReader } from '../auth/authReader';
import { COLLECTION_POLICY_ACTIONS } from '../auth/policy';
import { isModel } from '../database/modelAccess.ts';
import { isLockedModel, withLockedModel } from '../database/modelPersistence';
import { concealableRefusal, NotFoundError, PreconditionFailedError } from '../errors/http';

import {
	applyConditionalGet,
	assertIfMatch,
	etagFromModel,
	ifMatchSatisfied,
	ifNoneMatchSatisfied,
} from './etag';
import { parsePositiveIntParam } from './validation';

type RouteModelAuthorization = (
	| { resource: string; action: string }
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

/** Checked, with the concealment decided; `prepareModelAuthorization` makes it. */
type PreparedAuthorization = RouteModelAuthorization & { readonly conceal: boolean };

type ModelResponsePolicy = Pick<RouteModelAuthorization, 'action' | 'etag' | 'requireIfMatch'>;

/** Every write to a bound record is checked against the validators the client sends. */
function checksModelPrecondition(method: string): boolean {
	return !['GET', 'HEAD', 'OPTIONS'].includes(method);
}

function mayApplyModelEtag(authorization: ModelResponsePolicy, method: string): boolean {
	return authorization.etag === true && (method === 'GET' || method === 'HEAD');
}

/** What one request hands to its record: who is calling, and the scope the record is read in. */
interface RecordScope {
	readonly auth: Pick<AuthReader, 'resolve'>;
	readonly database: object;
}

type AuthorizeRecord<Scope extends RecordScope> = (
	resource: string,
	action: string,
	user: AuthUser | null,
	model: unknown,
	scope: Scope,
) => void | Promise<void>;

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

/** A route segment as the id of a record, or null for one that names none. */
function parseRecordId(value: string): number | null {
	try {
		return parsePositiveIntParam(value);
	} catch {
		return null;
	}
}

/** The record a route segment names, and on a nested route the record it was found under. */
interface BoundRecord<TModel> {
	readonly record: TModel | null | undefined;
	readonly parent?: object | undefined;
}

interface RecordBinding<TRequest extends Request, TModel, Scope extends RecordScope> {
	/** The path parameter that names the record. */
	readonly param: string;
	/** `key` is the segment as the request has it: one that is no key of a record finds none. */
	readonly find: (
		key: string,
		request: TRequest,
		scope: Scope,
	) => Promise<BoundRecord<TModel> | null | undefined>;
	readonly authorization: PreparedAuthorization;
	readonly authorize: AuthorizeRecord<Scope>;
	/** Conditional requests are answered. */
	readonly conditional: boolean;
}

type BoundHandler<TRequest extends Request, TModel, Scope> = (
	request: TRequest,
	record: NonNullable<TModel>,
	scope: Scope,
	parent?: object,
) => Response | Promise<Response>;

function isReboundModel<M extends object>(original: M, rebound: object): rebound is M {
	return original.constructor === rebound.constructor;
}

function prepareModelAuthorization(authorization: RouteModelAuthorization): PreparedAuthorization {
	const { action } = authorization;

	if (typeof action !== 'string' || !action || COLLECTION_POLICY_ACTIONS.has(action)) {
		throw new TypeError('A bound model checks an action that decides for one record.');
	}

	return Object.freeze({ ...authorization, conceal: authorization.conceal !== false });
}

/** Find the record, ask its policy and check the validators of a write, then run the handler. */
function bindRecord<
	TRequest extends Request & { readonly params: object },
	TModel,
	Scope extends RecordScope,
>(
	{ param, find, authorization, authorize, conditional }: RecordBinding<TRequest, TModel, Scope>,
	handler: BoundHandler<TRequest, TModel, Scope>,
) {
	const lookup = async (request: TRequest, scope: Scope) => {
		const key = String(Reflect.get(request.params, param) ?? '');

		const found = key ? await find(key, request, scope) : undefined;

		return found?.record == null ? undefined : { model: found.record, parent: found.parent };
	};

	const permit = async (request: TRequest, model: unknown, scope: Scope) => {
		if ('open' in authorization) {
			return;
		}

		const user = await scope.auth.resolve(request);

		try {
			await authorize(authorization.resource, authorization.action, user, model, scope);
		} catch (error) {
			// Someone who only has to set up their account is told so, not that the record is missing.
			if (authorization.conceal && concealableRefusal(error)) {
				throw new NotFoundError();
			}

			throw error;
		}
	};

	return async (request: TRequest, scope: Scope): Promise<Response> => {
		const bound = await lookup(request, scope);

		if (!bound) {
			throw new NotFoundError();
		}

		const { model, parent } = bound;

		await permit(request, model, scope);

		if (conditional && enforceWritePrecondition(request, model, authorization) && isModel(model)) {
			const conflict = () => new PreconditionFailedError('Resource changed before the write.');

			return withLockedModel(
				model,
				async (locked, database, latest) => {
					const held: Scope =
						database === scope.database ? scope : Object.freeze({ ...scope, database });

					if (latest) {
						const tag = etagFromModel(latest);

						if (
							(request.headers.has('if-match') && !ifMatchSatisfied(request, tag)) ||
							ifNoneMatchSatisfied(request, tag)
						) {
							throw conflict();
						}

						// A record that moved out of reach has changed, as far as this write can tell.
						const refreshed = await lookup(request, held);

						if (
							!refreshed ||
							!isModel(refreshed.model) ||
							!isLockedModel(locked, refreshed.model, latest)
						) {
							throw conflict();
						}

						await permit(request, refreshed.model, held);
						enforceWritePrecondition(request, refreshed.model, authorization);

						return handler(request, refreshed.model, held, refreshed.parent);
					}

					if (!isReboundModel(model, locked)) {
						throw new TypeError('Locked model does not match the authorized model class.');
					}

					return handler(request, locked, held, parent);
				},
				conflict,
			);
		}

		const response = await handler(request, model, scope, parent);

		if (
			conditional &&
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

export type { BoundRecord, RecordBinding, RouteModelAuthorization };
export {
	bindRecord,
	checksModelPrecondition,
	mayApplyModelEtag,
	parseRecordId,
	prepareModelAuthorization,
};
