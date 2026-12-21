import {
	type AnyModelClass,
	type ClassModelRow,
	modelFieldKind,
	modelTable,
} from '@getstrata/core/database/model';
import {
	type ResourceActions,
	type ResourceRouteMap,
	resourceRoutes,
	type RouteRequest,
} from '@getstrata/core/http/route';

import { assertHttpHandler, type ComposedRouteHandler } from '#strata-http-route';

import type { HttpKernel } from './httpKernel';
import type { HttpRouteOptions } from './httpRoutePolicy';
import type { BusinessRequestPorts, BusinessRouteHandler } from './persistenceContracts';

type MemberRequest = RouteRequest<{ id: string }>;

const actionOptionNames = [
	'ability',
	'admin',
	'middleware',
	'openApi',
	'passwordConfirm',
	'request',
	'signed',
	'throttle',
] as const;

type ActionOptions<T extends Request> = Pick<
	HttpRouteOptions<T>,
	(typeof actionOptionNames)[number]
>;

interface MemberOptions extends ActionOptions<MemberRequest> {
	readonly conceal?: boolean;
	readonly etag?: boolean;
	readonly requireIfMatch?: boolean;
}

type MemberHandler<M> = (
	request: MemberRequest,
	model: M,
	ports: BusinessRequestPorts,
) => Response | Promise<Response>;

interface ModelResourceController<M> {
	readonly index: BusinessRouteHandler;
	readonly create: BusinessRouteHandler;
	readonly store: BusinessRouteHandler;
	readonly show: MemberHandler<M>;
	readonly edit: MemberHandler<M>;
	readonly update: MemberHandler<M>;
	readonly destroy: MemberHandler<M>;
}

interface ModelResourceActions {
	readonly index?: true | ActionOptions<Request>;
	readonly create?: true | ActionOptions<Request>;
	readonly store?: true | ActionOptions<Request>;
	readonly show?: true | MemberOptions;
	readonly edit?: true | MemberOptions;
	readonly update?: true | MemberOptions;
	readonly destroy?: true | MemberOptions;
}

type ScalarModelKey<R> = {
	[K in keyof R & string]: NonNullable<R[K]> extends string | number ? K : never;
}[keyof R & string];

interface ModelResourceOptions<C extends AnyModelClass, A extends ModelResourceActions> {
	readonly model: C;
	readonly policy: string;
	readonly auth?: 'required' | 'verified';
	readonly surface?: 'web' | 'api';
	/** A declared scalar column with a unique value in the resource's scope. Defaults to the primary key. */
	readonly key?: ScalarModelKey<ClassModelRow<NoInfer<C>>>;
	readonly actions: A & Record<Exclude<keyof A, keyof ModelResourceActions>, never>;
	readonly controller: Pick<
		ModelResourceController<NoInfer<C['prototype']>>,
		keyof A & keyof ModelResourceActions
	>;
}

type ModelResourceRouteMap<P extends string, A> = ResourceRouteMap<
	P,
	{
		[K in keyof A as K extends keyof ResourceActions ? K : never]: K extends
			'index' | 'create' | 'store'
			? ComposedRouteHandler
			: ComposedRouteHandler<MemberRequest>;
	}
>;

function assertActionOptions(options: ActionOptions<Request> | ActionOptions<MemberRequest>): void {
	for (const name of Object.keys(options)) {
		if (!actionOptionNames.some((allowed) => allowed === name)) {
			throw new TypeError(`Invalid model resource action option: ${name}`);
		}
	}
}

function modelResourceRoutes<
	const P extends string,
	const C extends AnyModelClass,
	const A extends ModelResourceActions,
>(kernel: HttpKernel, path: P, options: ModelResourceOptions<C, A>): ModelResourceRouteMap<P, A>;
function modelResourceRoutes<C extends AnyModelClass, A extends ModelResourceActions>(
	kernel: HttpKernel,
	path: string,
	options: ModelResourceOptions<C, A>,
) {
	const { model, policy, auth = 'required', surface = 'api' } = options;

	const actions = { ...options.actions };

	const controller: Partial<ModelResourceController<C['prototype']>> = options.controller;

	if (typeof policy !== 'string' || !policy.trim()) {
		throw new TypeError('Model resources require a policy name.');
	}

	if (auth !== 'required' && auth !== 'verified') {
		throw new TypeError('Model resources require authenticated routes.');
	}

	for (const [name, action] of Object.entries(actions)) {
		if (
			!['index', 'create', 'store', 'show', 'edit', 'update', 'destroy'].includes(name) ||
			(action !== true && (!action || typeof action !== 'object'))
		) {
			throw new TypeError(`Invalid resource action: ${name}`);
		}
	}

	const collection = (
		handler: BusinessRouteHandler | undefined,
		settings: true | ActionOptions<Request>,
		action: 'viewAny' | 'create',
	) => {
		assertHttpHandler(handler);
		const route = settings === true ? {} : settings;

		assertActionOptions(route);

		return kernel.route(handler.bind(controller), {
			...route,
			auth,
			surface,
			policy: { resource: policy, action },
		});
	};

	const { primaryKey } = modelTable(model);

	const column = options.key ?? primaryKey;

	const member = (
		handler: MemberHandler<C['prototype']> | undefined,
		settings: true | MemberOptions,
		action: 'view' | 'update' | 'delete',
	) => {
		assertHttpHandler(handler);
		const { conceal, etag, requireIfMatch, ...route } = settings === true ? {} : settings;

		assertActionOptions(route);

		const kind = modelFieldKind(model, column);

		if (!kind) {
			throw new TypeError(
				`Model resource key "${column}" must be a declared string or number field.`,
			);
		}

		const lookup = (key: number | string, _request: Request, { database }: BusinessRequestPorts) =>
			database
				.model(model)
				.query()
				.whereDynamic({ [column]: key })
				.first();

		const authorization = { resource: policy, action, conceal, etag, requireIfMatch };

		const routeOptions = { ...route, auth, surface };

		const bound = handler.bind(controller);

		return kind === 'number'
			? kernel.bindModel('id', lookup, authorization, bound, routeOptions)
			: kernel.bindModelByKey('id', lookup, authorization, bound, routeOptions);
	};

	const { index, create, store, show, edit, update, destroy } = actions;

	// The native route builder receives exactly the actions declared at each of these keys.
	return resourceRoutes(path, {
		...(index && { index: collection(controller.index, index, 'viewAny') }),
		...(create && { create: collection(controller.create, create, 'create') }),
		...(store && { store: collection(controller.store, store, 'create') }),
		...(show && { show: member(controller.show, show, 'view') }),
		...(edit && { edit: member(controller.edit, edit, 'update') }),
		...(update && { update: member(controller.update, update, 'update') }),
		...(destroy && { destroy: member(controller.destroy, destroy, 'delete') }),
	});
}

export type { ModelResourceActions, ModelResourceOptions, ModelResourceRouteMap };
export { modelResourceRoutes };
