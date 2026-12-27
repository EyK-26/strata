/** The transport and the kernel under a route map, without the declarations applications write. */
import type { AppRouteDeclarations } from '#core/contracts/di';
import type { OpenApiRouteMap } from '#core/openapi/registeredRoute';

import type { AppDependencies, AppRouteMap } from '../../src/bootstrap/contracts';
import { createHttpKernel, type HttpKernel } from '../../src/bootstrap/httpKernel';
import { readOwnedRouteDispatch } from '../../src/bootstrap/ownedHttpRoute';
import type { BusinessRouteHandler } from '../../src/bootstrap/persistenceContracts';
import { compileRoutes } from '../../src/bootstrap/routeCompiler';

/** Gives every handler of a map that is no kernel route yet to the kernel. */
export function kernelHandlers(
	kernel: HttpKernel,
	routes: Readonly<Record<string, unknown>>,
	surface: 'api' | 'web' = 'api',
): AppRouteDeclarations {
	const entered: Record<string, unknown> = {};

	const enter = (value: unknown): unknown => {
		return typeof value === 'function' && !readOwnedRouteDispatch(value)
			? kernel.route(value as BusinessRouteHandler, { surface })
			: value;
	};

	const isMethodMap = (value: unknown): value is object =>
		Object.getPrototypeOf(value ?? 0) === Object.prototype &&
		Object.keys(value as object).every((key) => key === key.toUpperCase());

	for (const [path, value] of Object.entries(routes)) {
		entered[path] = isMethodMap(value)
			? Object.fromEntries(Object.entries(value).map(([method, one]) => [method, enter(one)]))
			: enter(value);
	}

	// What is no handler stays for the compiler to judge.
	return entered as AppRouteDeclarations;
}

export function kernelRoutes(
	dependencies: AppDependencies,
	declare: (kernel: HttpKernel) => AppRouteDeclarations,
	surface: 'api' | 'web' = 'api',
	metadata?: OpenApiRouteMap,
): AppRouteMap {
	const kernel = createHttpKernel(dependencies);

	return compileRoutes([
		{ name: 'routes', routes: kernelHandlers(kernel, declare(kernel), surface), metadata },
	]);
}
