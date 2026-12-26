import { createOpenApiCheckCommand } from '#cli/openapi';

import { bootstrapFixtureRoutes } from './registerOpenApiRoutes';

const openapiCheckCommand = (...args: string[]) =>
	createOpenApiCheckCommand(bootstrapFixtureRoutes, undefined, undefined, args.includes('--sdk'))();

export { openapiCheckCommand };
