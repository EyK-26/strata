import { createOpenApiCheckCommand } from '../../../packages/strata-cli/src/openapi';

import { bootstrapFixtureRoutes } from './registerOpenApiRoutes';

const openapiCheckCommand = (...args: string[]) =>
	createOpenApiCheckCommand(bootstrapFixtureRoutes, undefined, undefined, args.includes('--sdk'))();

export { openapiCheckCommand };
