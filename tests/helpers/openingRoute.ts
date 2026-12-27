import type { BusinessRouteHandler, RouteEntry } from '#bootstrap/persistenceContracts';

/** The entry of a route that decides nothing before its work. */
export function openingRoute<T extends Request = Request>(
	handler: BusinessRouteHandler<T>,
): RouteEntry<T> {
	return (_request, open) => open(handler);
}
