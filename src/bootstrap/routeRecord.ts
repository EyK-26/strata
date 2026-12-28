import type { RouteDescription, RouteRecord } from '#core/openapi/registeredRoute';

import { immutableCopy } from './routeContract';

type Composed = (...args: never) => unknown;

const routeRecords = new WeakMap<object, RouteRecord>();

/** Written by the kernel for each route it composes. */
function writeRouteRecord(handler: Composed, record: RouteRecord): void {
	routeRecords.set(handler, Object.freeze(record));
}

/** Add what `defineRoutes` says about a composed route. */
function describeRouteRecord(handler: Composed, declared: RouteDescription): void {
	const record = routeRecords.get(handler);

	if (record) {
		writeRouteRecord(handler, { ...record, declared: immutableCopy(declared) });
	}
}

/** What the kernel decided about a handler; undefined for one it did not compose. */
function routeRecord(handler: unknown): RouteRecord | undefined {
	return typeof handler === 'function' ? routeRecords.get(handler) : undefined;
}

export { describeRouteRecord, routeRecord, writeRouteRecord };
