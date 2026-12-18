import type { BunFile, HTMLBundle } from 'bun';

import type { CacheLike } from '../../types/services';
import type { Storage } from '../storage/storage';

import type {
	ConfigStore,
	ConfigStoreLike,
	ServiceContainer,
	ServiceFactory,
	ServiceToken,
} from './container';
import type { PersistenceInvocation } from './persistence';

/**
 * A route callback: a handler from `kernel.route` (callable with the request alone, with its
 * ports, or with Bun's server), or a native `(request, server)` handler. A native handler that
 * upgrades the request to a WebSocket returns `undefined`, as Bun allows.
 */
type AppRouteCallback = (
	request: never,
	...rest: never[]
) => Response | undefined | Promise<Response | undefined>;

type AppRouteMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'OPTIONS';

/** Per-method handlers; a `Response` is served as a static reply. */
type AppRouteMethodMap = { readonly [Method in AppRouteMethod]?: AppRouteCallback | Response };

/** Values Bun serves natively: an HTML bundle import, a file, or a directory. */
type AppNativeRouteValue =
	HTMLBundle | BunFile | { readonly dir: string; readonly statCache?: boolean };

/** One route value the route compiler accepts; `false` leaves the path to the fallback. */
type AppRouteValue = Response | AppRouteCallback | AppRouteMethodMap | AppNativeRouteValue | false;

/**
 * A typed route declaration: what a module's `routes()` and `webRoutes()` hooks return and what
 * the route compiler accepts. A value the compiler would reject at boot (an unknown method, a
 * non-function handler) fails to compile; the compiler still checks every value at runtime.
 */
type AppRouteDeclarations = { readonly [path: string]: AppRouteValue };

/** One entry of a compiled route map: the compiler serves a bare `Response` as a method map. */
type AppRouteEntry = AppRouteCallback | AppRouteMethodMap | AppNativeRouteValue | false;

/**
 * A compiled or composed route map, as the framework returns it. Read a handler back out of it
 * with `routeHandler` from `@getstrata/bootstrap/testing`.
 */
type AppRouteMap = { readonly [path: string]: AppRouteEntry };

type CachedJson = <T>(
	cacheKey: string,
	loader: () => Promise<T>,
	tags?: string[],
	request?: Request,
) => Promise<Response>;

interface AppDependencies {
	readonly invoke: PersistenceInvocation;
	container: ServiceContainer;
	cache: CacheLike;
	storage: Storage;
}

type MutableAppDependencies = Partial<Omit<AppDependencies, 'container'>> &
	Pick<AppDependencies, 'container'>;

interface ProviderContext {
	readonly invoke: PersistenceInvocation;
	container: ServiceContainer;
	config: ConfigStore;
	dependencies: MutableAppDependencies;
	/** Register owned resources immediately; flush precedes close, each in reverse order. */
	onCleanup(handler: () => void | Promise<void>, phase?: 'drain' | 'flush' | 'close'): void;
}

interface ServiceProvider {
	name: string;
	register?(context: ProviderContext): void | Promise<void>;
	boot?(context: ProviderContext): void | Promise<void>;
}

interface AppContext {
	container: ServiceContainer;
	config: ConfigStoreLike;
	dependencies: AppDependencies;
}

const requiredDependencyKeys = [
	'container',
	'invoke',
	'cache',
	'storage',
] as const satisfies readonly (keyof AppDependencies)[];

function getRequiredDependency<K extends keyof AppDependencies>(
	dependencies: Partial<AppDependencies>,
	key: K,
): AppDependencies[K] {
	const dependency = dependencies[key];

	if (dependency === undefined) {
		throw new Error(`Required dependency "${key}" is not registered.`);
	}

	return dependency;
}

function assertAppDependenciesComplete(
	dependencies: MutableAppDependencies,
): asserts dependencies is AppDependencies {
	if (dependencies.invoke !== undefined && typeof dependencies.invoke !== 'function') {
		throw new TypeError('Application persistence invocation must be a function.');
	}

	for (const key of requiredDependencyKeys) {
		getRequiredDependency(dependencies, key);
	}
}

function resolveService<T>(dependencies: AppDependencies, token: ServiceToken<T>): T {
	return dependencies.container.resolve(token);
}

export type {
	AppContext,
	AppDependencies,
	AppNativeRouteValue,
	AppRouteCallback,
	AppRouteDeclarations,
	AppRouteEntry,
	AppRouteMap,
	AppRouteMethod,
	AppRouteMethodMap,
	AppRouteValue,
	CachedJson,
	MutableAppDependencies,
	ProviderContext,
	ServiceFactory,
	ServiceProvider,
};
export { assertAppDependenciesComplete, getRequiredDependency, resolveService };
