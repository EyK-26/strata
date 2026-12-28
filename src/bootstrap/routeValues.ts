import type { BunFile, HTMLBundle } from 'bun';

import type {
	AppNativeRouteValue,
	AppRouteCallback,
	AppRouteMethod,
	AppRouteMethodMap,
} from '#core/contracts/di';

/** Runtime guards for route map values. Route maps come from user code, so types are not proof. */
const ROUTE_METHODS = [
	'GET',
	'HEAD',
	'POST',
	'PUT',
	'DELETE',
	'PATCH',
	'OPTIONS',
] as const satisfies readonly AppRouteMethod[];

const routeMethodNames: ReadonlySet<string> = new Set(ROUTE_METHODS);

function isRouteMethod(value: string): value is AppRouteMethod {
	return routeMethodNames.has(value);
}

/**
 * A callable route. Only `typeof` can be checked: a function's parameter contract is not visible
 * at runtime, so the handler signature is taken on trust and enforced where it is invoked.
 */
function isRouteCallback(value: unknown): value is AppRouteCallback {
	return typeof value === 'function';
}

function isRouteMethodHandler(value: unknown): value is AppRouteCallback | Response {
	return isRouteCallback(value) || value instanceof Response;
}

function isHtmlBundle(value: unknown): value is HTMLBundle {
	return Object.prototype.toString.call(value) === '[object HTMLBundle]';
}

function isBunFile(value: unknown): value is BunFile {
	return value instanceof Blob && 'exists' in value && typeof value.exists === 'function';
}

/** A plain `{ dir, statCache? }` object with a non-empty directory and no other keys. */
function isDirectoryRoute(
	value: unknown,
): value is { readonly dir: string; readonly statCache?: boolean } {
	return (
		value !== null &&
		typeof value === 'object' &&
		Object.getPrototypeOf(value) === Object.prototype &&
		'dir' in value &&
		typeof value.dir === 'string' &&
		value.dir.length > 0 &&
		Object.entries(value).every(
			([key, entry]) => key === 'dir' || (key === 'statCache' && typeof entry === 'boolean'),
		)
	);
}

function isNativeRouteValue(value: unknown): value is AppNativeRouteValue {
	return isHtmlBundle(value) || isBunFile(value) || isDirectoryRoute(value);
}

/** A compiled method map: at least one executable method, each a callback or a static reply. */
function isRouteMethodMap(value: unknown): value is AppRouteMethodMap {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}

	const entries = Object.entries(value);

	return (
		entries.length > 0 &&
		entries.every(([method, handler]) => isRouteMethod(method) && isRouteMethodHandler(handler))
	);
}

/** `signed` is on or off, or the other paths a signature of the route may name. */
function isSignedOption(value: unknown): value is boolean | readonly string[] {
	return (
		typeof value === 'boolean' ||
		(Array.isArray(value) && value.every((path) => typeof path === 'string' && path.trim() !== ''))
	);
}

export {
	isBunFile,
	isDirectoryRoute,
	isHtmlBundle,
	isNativeRouteValue,
	isRouteCallback,
	isRouteMethod,
	isRouteMethodHandler,
	isRouteMethodMap,
	isSignedOption,
	ROUTE_METHODS,
};
