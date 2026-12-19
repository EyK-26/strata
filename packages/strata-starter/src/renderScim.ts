import type { RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

const controller = `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import type { StarterAuthServices } from "../../bootstrap/auth.ts";

export class ScimController {
  readonly dispatch: BusinessRouteHandler;

  constructor(services: StarterAuthServices) {
    this.dispatch = services.scim;
  }
}
`;

const routes = `export function scimApiRoutes(context: ModuleRouteContext): AppRouteDeclarations {
  const { kernel, dependencies } = context;

  const services = dependencies.container.resolve(STARTER_AUTH_SERVICES);

  const controller = new ScimController(services);

  const scim = [kernel.scimThrottle({
    namespace: services.config.throttleNamespace,
    resolveTenant: services.config.scimTenantForToken,
    maxAttempts: 120,
    decaySeconds: 60,
  })];

  const dispatch = kernel.route(controller.dispatch, { scim, csrf: "exempt" });

  return compileRouteMap({
    "/scim/v2/ServiceProviderConfig": { GET: dispatch },
    "/scim/v2/Schemas": { GET: dispatch },
    "/scim/v2/Schemas/:id": { GET: dispatch },
    "/scim/v2/ResourceTypes": { GET: dispatch },
    "/scim/v2/ResourceTypes/:id": { GET: dispatch },
    "/scim/v2/Users": { GET: dispatch, POST: dispatch },
    "/scim/v2/Users/:id": { GET: dispatch, PUT: dispatch, PATCH: dispatch, DELETE: dispatch },
    "/scim/v2/*": dispatch,
    "/scim/v2": dispatch,
  }, { metadata: services.scim.openApi });
}
`;

/** Render the protocol mounting point. The framework owns SCIM request processing. */
export function renderScimHttp(plan: StarterFeaturePlan): RenderedHttpFeature | null {
	return plan.decisions.scim
		? {
				files: { 'http/controllers/ScimController.ts': controller },
				api: { name: 'scimApiRoutes', source: routes },
			}
		: null;
}

export function renderScimModule(plan: StarterFeaturePlan): string | null {
	return plan.decisions.scim ? controller + routes : null;
}
