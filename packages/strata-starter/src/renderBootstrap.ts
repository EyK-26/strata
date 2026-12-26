import type { StarterFeaturePlan } from './featurePlan.ts';

/** A project name as `defineApplication` accepts one. */
function applicationName(projectName: string): string {
	return (
		projectName
			.toLowerCase()
			.replaceAll('_', '-')
			.replace(/^[^a-z]+/, '') || 'app'
	);
}

/** `src/app.ts`: the application definition, naming only what the application uses. */
function renderApplicationTs(projectName: string, plan: StarterFeaturePlan): string {
	const { layers, decisions } = plan;

	const entries = [
		`name: ${JSON.stringify(applicationName(projectName))},`,
		layers.frontend === 'react' ? 'frontend: "react",' : undefined,
		decisions.rls ? 'tenancy: "rls",' : undefined,
		'auth,',
		decisions.serverViews
			? 'routes: { api: apiRoutes, web: webRoutes },'
			: 'routes: { api: apiRoutes },',
		layers.extras.metrics ? 'metrics: true,' : undefined,
		layers.extras.billing ? 'billing: true,' : undefined,
		layers.extras.webhooks ? 'webhooks: true,' : undefined,
		decisions.rls ? 'runtimeGrants,' : undefined,
	].filter((entry) => entry !== undefined);

	return `import { defineApplication } from "@getstrata/framework/application";
import auth from "./config/auth.ts";
${decisions.rls ? 'import { runtimeGrants } from "./db/runtimeGrants.ts";\n' : ''}import apiRoutes from "./routes/api.ts";
${decisions.serverViews ? 'import webRoutes from "./routes/web.ts";\n' : ''}
export default defineApplication({
${entries.map((entry) => `  ${entry}`).join('\n')}
});

// url(), route() and useForm check these names; a module lists its own in its index.ts.
declare module "@getstrata/framework/routes" {
  interface RouteRegistry {
    api: typeof apiRoutes;
${decisions.serverViews ? '    web: typeof webRoutes;\n' : ''}  }
}
`;
}

export { renderApplicationTs };
