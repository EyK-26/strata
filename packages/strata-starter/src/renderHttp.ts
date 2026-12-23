import type { RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';
import { renderAuthHttp, renderHomeHttp } from './renderAuthFlows.ts';
import { renderBillingHttp } from './renderIntegrations.ts';
import { renderPasskeys } from './renderPasskeys.ts';
import { renderScimHttp } from './renderScim.ts';
import { renderWebhookHttp } from './renderWebhooks.ts';

/** Render controller implementations and the two explicit application route entry points. */
export function renderHttpFiles(plan: StarterFeaturePlan): Readonly<Record<string, string>> {
	const auth = renderAuthHttp(plan);

	const features = [
		...(plan.decisions.serverViews ? [renderHomeHttp()] : []),
		auth,
		...(plan.layers.passkeys ? [renderPasskeys(plan)] : []),
		renderScimHttp(plan),
		renderBillingHttp(plan),
		renderWebhookHttp(plan),
	].filter((feature): feature is RenderedHttpFeature => feature !== null);

	const files: Record<string, string> = Object.assign(
		{},
		...features.map((feature) => feature.files),
	);

	const imports = {
		api: [
			'import { accountRequestContracts } from "@getstrata/bootstrap/auth/accountWorkflows";',
			`import { ${['accountOkResponse', ...(plan.decisions.cookie ? ['csrfResponse'] : []), ...(plan.decisions.token ? ['issuedApiToken'] : [])].join(', ')} } from "@getstrata/bootstrap/auth/accountApiController";`,
			...(plan.decisions.saml ||
			(plan.decisions.htmlAuth && (plan.decisions.github || plan.decisions.oidc))
				? ['import { SingleSignOnController } from "@getstrata/bootstrap/auth/enterpriseHttp";']
				: []),
			...(plan.layers.passkeys
				? ['import { passkeyRoutes } from "../http/controllers/PasskeyController.ts";']
				: []),
			'import { AuthController } from "../http/controllers/AuthController.ts";',
			'import { STARTER_AUTH_SERVICES } from "../bootstrap/auth.ts";',
			...(plan.decisions.scim
				? ['import { ScimController } from "../http/controllers/ScimController.ts";']
				: []),
			...(plan.layers.extras.webhooks
				? [
						'import { WebhookController } from "../http/controllers/WebhookController.ts";',
						'import { APPLICATION_WEBHOOKS } from "@getstrata/bootstrap/application";',
					]
				: []),
			...(plan.layers.extras.billing
				? [
						'import { BillingController } from "../http/controllers/BillingController.ts";',
						'import { APPLICATION_BILLING } from "@getstrata/bootstrap/application";',
					]
				: []),
		],
		web: [
			...(plan.decisions.serverViews
				? ['import { CORE_VIEW_RENDERER_TOKEN } from "@getstrata/core/view";']
				: []),
			...(plan.decisions.serverViews
				? ['import { HomeController } from "../http/controllers/HomeController.ts";']
				: []),
			...(plan.decisions.htmlAuth
				? [
						'import { AuthWebController } from "../http/controllers/AuthWebController.ts";',
						'import { STARTER_AUTH_SERVICES } from "../bootstrap/auth.ts";',
					]
				: []),
		],
	};

	for (const kind of ['api', 'web'] as const) {
		const routes = features.flatMap((feature) => {
			const route = feature[kind];

			return route ? [route] : [];
		});

		const declared = routes.some((route) => route.source.includes('AppRouteDeclarations'));

		files[`routes/${kind}.ts`] =
			`import type { ${declared ? 'AppRouteDeclarations, ' : ''}AppRouteMap, ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import { ${kind === 'api' && plan.decisions.scim ? 'compileRouteMap, ' : ''}composeRouteMaps${kind === 'api' && plan.layers.extras.webhooks ? ', defineRoutes' : ''} } from "@getstrata/bootstrap/routePlan";
${imports[kind].filter(Boolean).join('\n')}

${routes.map((route) => route.source).join('\n\n')}

/** Register ${kind === 'api' ? 'API' : 'browser'} endpoints and their middleware here. */
export function ${kind}Routes(${routes.length ? 'context' : '_context'}: ModuleRouteContext): AppRouteMap {
  return composeRouteMaps(${routes.map((route) => `{ name: "${route.name}", routes: ${route.name}(context) }`).join(', ')});
}
`;
	}

	return files;
}
