import type { BunFile, HTMLBundle } from 'bun';

import type { Storage } from '../storage/storage';

import type { CacheLike } from './cache';
import type { PersistenceInvocation } from './persistence';
import type { ServiceResolver } from './token';

/** A route handler. A composed one takes the request alone and answers with a response. */
type AppRouteCallback = (request: never) => Response | Promise<Response>;

type AppRouteMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'OPTIONS';

/** Per-method handlers. */
type AppRouteMethodMap = { readonly [Method in AppRouteMethod]?: AppRouteCallback };

/** Values Bun serves natively: an HTML bundle import, a file, or a directory. */
type AppNativeRouteValue =
	HTMLBundle | BunFile | { readonly dir: string; readonly statCache?: boolean };

/** One route value the route compiler accepts; `false` leaves the path to the fallback. */
type AppRouteValue = AppRouteCallback | AppRouteMethodMap | AppNativeRouteValue | false;

/**
 * A route map: what the framework declares and composes. A value the compiler would reject at
 * boot (an unknown method, a non-function handler) fails to compile; the compiler still checks
 * every value at runtime.
 */
type AppRouteMap = { readonly [path: string]: AppRouteValue };

interface AppDependencies {
	readonly invoke: PersistenceInvocation;
	container: ServiceResolver;
	cache: CacheLike;
	storage: Storage;
}

export type {
	AppDependencies,
	AppNativeRouteValue,
	AppRouteCallback,
	AppRouteMap,
	AppRouteMethod,
	AppRouteMethodMap,
	AppRouteValue,
};
