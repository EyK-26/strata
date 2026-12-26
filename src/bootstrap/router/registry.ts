/** The route names of each application, with the paths they are served under. */
import { bootRefusal } from '../bootRefusal';

import type { UrlFor } from './types';
import { buildRouteUrl, parsePathTemplate, type PathTemplate, type RouteValue } from './urls';

interface NamedRoute {
	readonly path: string;
	readonly methods: readonly string[];
	/** Declared `signed: true`. */
	readonly signed: boolean;
	/** The route set and module that declared the name. */
	readonly routes: object;
	readonly source: string;
}

/** A registered name with its path parsed, once. */
type RegisteredName = NamedRoute & { readonly template: PathTemplate | undefined };

const registries = new WeakMap<object, Map<string, RegisteredName>>();

/** Parsed once; an asset pattern has no template, and `url()` then says what is wrong. */
function templateOf(path: string): PathTemplate | undefined {
	try {
		return parsePathTemplate(path);
	} catch {
		return undefined;
	}
}

/** Route names are unique across one application's route sets. */
function registerRoute(application: object, name: string, route: NamedRoute): void {
	const names = registries.get(application) ?? new Map<string, RegisteredName>();

	registries.set(application, names);
	const previous = names.get(name);

	if (previous && (previous.routes !== route.routes || previous.source !== route.source)) {
		throw bootRefusal(`Duplicate route name "${name}" (${previous.source} and ${route.source}).`);
	}

	names.set(name, { ...route, template: templateOf(route.path) });
}

/** The application is asked for when a URL is built, so this can be made before it exists. */
function routeUrls(application: () => object): UrlFor {
	return (name: string, params: Readonly<Record<string, RouteValue>> = {}) => {
		const route = registries.get(application())?.get(name);

		if (!route) {
			throw new Error(`Unknown route "${name}".`);
		}

		return buildRouteUrl(route.template ?? parsePathTemplate(route.path), params, name);
	};
}

/** The declared verb and path of a named route, for the forms and links of a page. */
function namedRoute(application: object, name: string): [method: string, path: string] | undefined {
	const route = registries.get(application)?.get(name);

	const [method] = route?.methods ?? [];

	return route && method ? [method, route.path] : undefined;
}

/**
 * The method a signed link of this route is made for, or null when the route is not signed, and
 * undefined for a name that is not registered.
 */
function linkMethod(application: object, name: string): string | null | undefined {
	const route = registries.get(application)?.get(name);

	if (!route) {
		return undefined;
	}

	const { signed, methods } = route;

	return signed ? (methods.includes('GET') ? 'GET' : (methods[0] ?? null)) : null;
}

export { linkMethod, namedRoute, registerRoute, routeUrls };
