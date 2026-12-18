import { renderApiAuthRoutes, renderApiResponseMappers } from './auth/renderApiRoutes.ts';
import { renderBrowserAuthRoutes, renderBrowserHelpers } from './auth/renderBrowserRoutes.ts';
import { renderAuthHttpImports } from './auth/renderHttpImports.ts';
import { createAuthRenderingContext } from './auth/renderingContext.ts';
import { ControllerActions, type RenderedHttpFeature } from './controllerActions.ts';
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

/**
 * App-owned HTTP actions. The account workflows (transactions, locks, throttle refunds and
 * security events) are package-provided; controllers map input to a workflow and its outcome
 * to a JSON or browser response.
 */
export function renderAuthHttp(plan: StarterFeaturePlan): RenderedHttpFeature {
	const context = createAuthRenderingContext(plan);

	const construction = (views: boolean) =>
		`  constructor(private readonly authServices: StarterAuthServices${views ? ', private readonly views: NamespacedViewRenderer' : ''}) {}`;

	const controller = (helpers: string, body: string) =>
		`${renderAuthHttpImports(`${helpers}\n${body}`)}${helpers}\n${body}`;

	const apiActions = new ControllerActions('AuthController');

	const api = renderApiAuthRoutes(context, apiActions);

	const files: Record<string, string> = {
		'http/controllers/AuthController.ts': controller(
			renderApiResponseMappers(context),
			apiActions.render(construction(false), ['authServices']),
		),
	};

	const webActions = new ControllerActions('AuthWebController');

	const web = renderBrowserAuthRoutes(context, webActions);

	if (web) {
		files['http/controllers/AuthWebController.ts'] = controller(
			renderBrowserHelpers(),
			webActions.render(construction(true), ['authServices', 'views']),
		);
	}

	return {
		files,
		api: { name: 'authApiRoutes', source: api },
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
