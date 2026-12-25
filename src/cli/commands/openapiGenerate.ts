import { createOpenApiGenerateCommand } from '../../../packages/strata-cli/src/openapi';

import { bootstrapFixtureRoutes } from './registerOpenApiRoutes';

const openapiGenerateCommand = (...args: string[]) =>
	createOpenApiGenerateCommand(
		bootstrapFixtureRoutes,
		undefined,
		undefined,
		args.includes('--sdk'),
	)();

export { openapiGenerateCommand };
