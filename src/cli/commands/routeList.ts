import { printRoutes } from '@getstrata/cli/openapi';

import { registerOpenApiRoutes } from './registerOpenApiRoutes';

export async function routeListCommand(...args: string[]): Promise<void> {
	printRoutes(await registerOpenApiRoutes(), args);
}
