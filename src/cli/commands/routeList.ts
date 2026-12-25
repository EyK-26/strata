import { printRoutes } from '../../../packages/strata-cli/src/openapi';

import { registerOpenApiRoutes } from './registerOpenApiRoutes';

export async function routeListCommand(...args: string[]): Promise<void> {
	printRoutes(await registerOpenApiRoutes(), args);
}
