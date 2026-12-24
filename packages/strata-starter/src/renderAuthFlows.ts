import type { RenderedHttpFeature } from './controllerActions.ts';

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
