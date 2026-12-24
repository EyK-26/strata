import type { RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { renderHomeHttp } from './renderAuthFlows.ts';

/** Render the application's own controllers and the two explicit route entry points. */
export function renderHttpFiles(plan: StarterFeaturePlan): Readonly<Record<string, string>> {
	const features: RenderedHttpFeature[] = [
		...(plan.decisions.serverViews ? [renderHomeHttp()] : []),
	];

	const files: Record<string, string> = Object.assign(
		{},
		...features.map((feature) => feature.files),
	);

	const imports = {
		api: [],
		web: plan.decisions.serverViews
			? [
					'import { CORE_VIEW_RENDERER_TOKEN } from "@getstrata/core/view";',
					'import { HomeController } from "../http/controllers/HomeController.ts";',
				]
			: [],
	};

	for (const kind of ['api', 'web'] as const) {
		const routes = features.flatMap((feature) => {
			const route = feature[kind];

			return route ? [route] : [];
		});

		const declared = routes.some((route) => route.source.includes('AppRouteDeclarations'));

		files[`routes/${kind}.ts`] =
			`import type { ${declared ? 'AppRouteDeclarations, ' : ''}AppRouteMap, ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import { composeRouteMaps } from "@getstrata/bootstrap/routePlan";
${imports[kind].map((line) => `${line}\n`).join('')}
${routes.map((route) => `${route.source}\n\n`).join('')}/** Register your ${kind === 'api' ? 'API' : 'browser'} endpoints here. Account routes come from config/auth.ts. */
export function ${kind}Routes(${routes.length ? 'context' : '_context'}: ModuleRouteContext): AppRouteMap {
  return composeRouteMaps(${routes.map((route) => `{ name: "${route.name}", routes: ${route.name}(context) }`).join(', ')});
}
`;
	}

	return files;
}
