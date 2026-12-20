import { renderApiAuthRoutes } from './auth/renderApiRoutes.ts';
import { renderBrowserAuthRoutes } from './auth/renderBrowserRoutes.ts';
import { createAuthRenderingContext } from './auth/renderingContext.ts';
import type { RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

function renderSiteModule(_plan: StarterFeaturePlan): string {
	return `import type { AppModule } from "@getstrata/bootstrap/contracts";
import { CORE_VIEW_RENDERER_TOKEN } from "@getstrata/core/view";

const siteModule: AppModule = {
  name: "site",
  order: 1,
  webRoutes({ kernel, dependencies }) {
    const views = dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN);
    return {
      "/": kernel.route(async (request) =>
        views.render("home", { layout: { title: "Welcome", description: "Welcome to your Strata app. Edit resources/js/Pages/Home.tsx to make it your own." } }, { request }), { surface: "web" }),
    };
  },
};

export default siteModule;
`;
}

export { renderSiteModule };

export function renderAuthHttp(plan: StarterFeaturePlan): RenderedHttpFeature {
	const context = createAuthRenderingContext(plan);

	const files: Record<string, string> = {
		'http/controllers/AuthController.ts': `import { AccountApiController } from "@getstrata/bootstrap/auth/accountApiController";
import type { StarterAuthServices } from "../../bootstrap/auth.ts";

/** Add application account actions here and register them in routes/api.ts. */
export class AuthController extends AccountApiController {
  constructor(authServices: StarterAuthServices) {
    super(authServices, { browserLinks: ${context.htmlAuth}, workspaceProfile: ${plan.decisions.rls}, emailVerification: ${context.verify} });
  }
}
`,
	};

	const web = renderBrowserAuthRoutes(context);

	if (web) {
		files['http/controllers/AuthWebController.ts'] =
			`import { AccountWebController } from "@getstrata/bootstrap/auth/accountWebController";
import type { NamespacedViewRenderer } from "@getstrata/core/view";
import type { StarterAuthServices } from "../../bootstrap/auth.ts";

/** Customize the auth pages in resources/js/Pages/Auth and their routes in routes/web.ts. */
export class AuthWebController extends AccountWebController {
  constructor(authServices: StarterAuthServices, views: NamespacedViewRenderer) {
    super(authServices, views, { emailVerification: ${context.verify}, github: ${context.github}, oidc: ${context.oidc}, saml: ${context.saml} });
  }
}
`;
	}

	return {
		files,
		api: { name: 'authApiRoutes', source: renderApiAuthRoutes(context) },
		...(web ? { web: { name: 'authWebRoutes', source: web } } : {}),
	};
}

export function renderHomeHttp(): RenderedHttpFeature {
	return {
		files: {
			'http/controllers/HomeController.ts': `import type { BusinessRouteHandler } from "@getstrata/bootstrap/persistenceContracts";
import type { ViewRenderer } from "@getstrata/core/view";

export class HomeController {
  constructor(private readonly views: ViewRenderer) {}

  readonly index: BusinessRouteHandler = async (request) =>
    this.views.render("home", { layout: { title: "Welcome", description: "Welcome to your Strata app. Edit resources/js/Pages/Home.tsx to make it your own." } }, { request });
}
`,
		},
		web: {
			name: 'homeWebRoutes',
			source: `export function homeWebRoutes(context: ModuleRouteContext): AppRouteDeclarations {
  const views = context.dependencies.container.resolve(CORE_VIEW_RENDERER_TOKEN);

  const controller = new HomeController(views);

  return { "/": context.kernel.route(controller.index, { surface: "web" }) };
}
`,
		},
	};
}
