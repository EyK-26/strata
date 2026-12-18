import type { AppRouteMap } from '@getstrata/core/contracts/di';

import type { CompiledRoutePlan } from './routeCompiler';
import { attachRouteInventory } from './routeCompiler';

function publishRoutePlan(plan: CompiledRoutePlan, routes: AppRouteMap = plan.routes): AppRouteMap {
	return attachRouteInventory(routes, plan.routes);
}

export { publishRoutePlan };
