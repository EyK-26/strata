import type { AppRouteCallback, AppRouteMap, AppRouteValue } from '#core/contracts/di';
import type {
	OpenApiOperation,
	OpenApiRouteMap,
	RegisteredRoute,
} from '#core/openapi/registeredRoute';

import { bootRefusal } from './bootRefusal';
import { immutableCopy } from './routeContract';
import { routeRecord } from './routeRecord';
import { isBunFile, isDirectoryRoute, isHtmlBundle, isRouteMethodMap } from './routeValues';

/** What each compiled map serves. Only the compiler writes it. */
const inventories = new WeakMap<object, readonly RegisteredRoute[]>();

/** The routes of one declarer, whose name a refused declaration reports. */
interface RouteSource {
	readonly name: string;
	readonly routes: AppRouteMap;
	/** The operations of handlers that serve several paths, such as those of SCIM. */
	readonly metadata?: OpenApiRouteMap;
}

/** The handler of each method the value serves; `*` is every method. */
function servedMethods(
	value: AppRouteValue,
	path: string,
): [method: string, handler: AppRouteCallback | undefined][] {
	// A wildcard path (`/prefix/*`) is a fallback: a bare handler there answers every method.
	if (typeof value === 'function') {
		return [[path.endsWith('/*') ? '*' : 'GET', value]];
	}

	if (isHtmlBundle(value)) {
		return [
			['GET', undefined],
			['HEAD', undefined],
		];
	}

	return isBunFile(value) || isDirectoryRoute(value) ? [['*', undefined]] : Object.entries(value);
}

/** A HEAD answers as its GET, without a body and without a name of its own. */
function headOperation(get: OpenApiOperation | undefined): OpenApiOperation | undefined {
	if (!get) {
		return undefined;
	}

	const { operationId: _operationId, requestBody: _requestBody, responses, ...head } = get;

	return {
		...head,
		...(responses && {
			responses: Object.fromEntries(
				Object.entries(responses).map(([status, { content: _content, ...response }]) => [
					status,
					response,
				]),
			),
		}),
	};
}

/** The HEAD the server answers for every GET that declares none of its own. */
function implicitHeads(inventory: readonly RegisteredRoute[]): RegisteredRoute[] {
	const declared = new Set(
		inventory.filter(({ method }) => method === 'HEAD').map(({ path }) => path),
	);

	return inventory
		.filter(({ method, path }) => method === 'GET' && !declared.has(path))
		.map(({ path, record, openApi }) => {
			const head = headOperation(openApi);

			return {
				method: 'HEAD',
				path,
				implicitHead: true,
				...(record && { record }),
				...(head && { openApi: immutableCopy(head) }),
			};
		});
}

/** Build the one map the server serves; two routes for one method of a path refuse the boot. */
function compileRoutes(sources: readonly RouteSource[]): AppRouteMap {
	const routes: Record<string, AppRouteValue> = Object.create(null);

	/** By the shape of the path: two paths may not differ in the names of parameters alone. */
	const claims = new Map<string, { path: string; owners: Map<string, string> }>();

	const inventory: RegisteredRoute[] = [];

	for (const { name, routes: declared, metadata } of sources) {
		for (const [path, value] of Object.entries(declared)) {
			// Only a `:` that starts a segment is a parameter; Bun reads `/files:batchGet` literally.
			const shape = path.replace(/(?<=\/):[^/]+/g, ':');

			const claim = claims.get(shape) ?? { path, owners: new Map<string, string>() };

			const [first] = claim.owners.values();

			if (claim.path !== path) {
				throw bootRefusal(
					`Ambiguous route parameter names: ${claim.path} (${first}) and ${path} (${name})`,
				);
			}

			const existing = routes[path];

			// Only method maps share a path: any other value owns it.
			const owned = existing && !(isRouteMethodMap(existing) && isRouteMethodMap(value));

			for (const [method, handler] of servedMethods(value, path)) {
				if (owned || claim.owners.has(method)) {
					throw bootRefusal(
						`Duplicate route: ${method} ${path} (${claim.owners.get(method) ?? first} and ${name})`,
					);
				}

				claim.owners.set(method, name);

				const record = routeRecord(handler);

				const own = Object.entries(metadata?.[path] ?? {}).find(([key]) => key === method)?.[1];

				const openApi = own ? { ...record?.openApi, ...own } : record?.openApi;

				inventory.push({
					method,
					path,
					...(record && { record }),
					...(openApi && { openApi: immutableCopy(openApi) }),
				});
			}

			claims.set(shape, claim);

			// What the compiler merged or copied is frozen; a file or a bundle stays the caller's.
			routes[path] = isRouteMethodMap(value)
				? Object.freeze(isRouteMethodMap(existing) ? { ...existing, ...value } : { ...value })
				: isDirectoryRoute(value)
					? Object.freeze({ ...value })
					: value;
		}
	}

	const compiled: AppRouteMap = Object.freeze(routes);

	inventories.set(
		compiled,
		Object.freeze(
			[...inventory, ...implicitHeads(inventory)]
				.map((entry) => Object.freeze(entry))
				.sort((left, right) => left.path.localeCompare(right.path)),
		),
	);

	return compiled;
}

function getRouteInventory(routes: object): readonly RegisteredRoute[] {
	const inventory = inventories.get(routes);

	if (!inventory) {
		throw new Error('Route map has not been compiled');
	}

	return inventory;
}

export type { RouteSource };
export { compileRoutes, getRouteInventory };
