/** The transport and the kernel under a route map, without the declarations applications write. */
import type { AppRouteDeclarations } from '@getstrata/core/contracts/di';
import type { OpenApiRouteMap } from '@getstrata/core/openapi/registeredRoute';

import type { AppDependencies, AppRouteMap } from '../../src/bootstrap/contracts';
import { createHttpKernel, type HttpKernel } from '../../src/bootstrap/httpKernel';
import { compileRoutePlan } from '../../src/bootstrap/routeCompiler';
import { publishRoutePlan } from '../../src/bootstrap/routeMetadata';

export function kernelRoutes(
	dependencies: AppDependencies,
	declare: (kernel: HttpKernel) => AppRouteDeclarations,
	surface: 'api' | 'web' = 'api',
	metadata?: OpenApiRouteMap,
): AppRouteMap {
	const kernel = createHttpKernel(dependencies);

	const plan = compileRoutePlan([
		{ name: 'routes', routes: declare(kernel), metadata, middleware: ['global', surface] },
	]);

	return publishRoutePlan(plan, kernel.routes(plan.routes, { surface }));
}
