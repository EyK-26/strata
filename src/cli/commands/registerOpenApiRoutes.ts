import {
	type AppBootstrap,
	registerAppOpenApiRoutes,
} from '../../../packages/strata-cli/src/openapi';
import { compileRoutePlan } from '../../bootstrap/routeCompiler';

/** Deterministic private CLI fixture. Actual generated API/HTML contracts run in packed-app E2E. */
const bootstrapFixtureRoutes = (async () => ({
	routes: compileRoutePlan([
		{
			name: 'fixture',
			routes: {
				'/health': { GET: async () => Response.json({ status: 'ok' }) },
				'/api/fixture': { GET: async () => Response.json({ fixture: true }) },
			},
		},
	]).routes,
})) satisfies AppBootstrap;

const registerOpenApiRoutes = () => registerAppOpenApiRoutes(bootstrapFixtureRoutes);

export { bootstrapFixtureRoutes, registerOpenApiRoutes };
