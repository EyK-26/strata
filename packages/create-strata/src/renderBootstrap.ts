import type { Decisions } from './decisions.ts';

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
function renderApplicationTs(projectName: string, decisions: Decisions): string {
	const entries = [
		`name: ${JSON.stringify(applicationName(projectName))},`,
		decisions.react ? 'frontend: "react",' : undefined,
		decisions.workspaces ? 'workspaces: true,' : undefined,
		'auth,',
		decisions.react ? 'routes: { api: apiRoutes, web: webRoutes },' : 'routes: { api: apiRoutes },',
		decisions.extras.metrics ? 'metrics: true,' : undefined,
		decisions.extras.billing ? 'billing: true,' : undefined,
		decisions.extras.webhooks ? 'webhooks: true,' : undefined,
		decisions.workspaces ? 'runtimeGrants,' : undefined,
	].filter((entry) => entry !== undefined);

	return `import { defineApplication } from "@getstrata/framework/application";
import auth from "./config/auth.ts";
${decisions.workspaces ? 'import { runtimeGrants } from "./db/runtimeGrants.ts";\n' : ''}import apiRoutes from "./routes/api.ts";
${decisions.react ? 'import webRoutes from "./routes/web.ts";\n' : ''}
export default defineApplication({
${entries.map((entry) => `  ${entry}`).join('\n')}
});

// url(), route() and useForm check these names; a module lists its own in its index.ts.
declare module "@getstrata/framework/routes" {
  interface RouteRegistry {
    api: typeof apiRoutes;
${decisions.react ? '    web: typeof webRoutes;\n' : ''}  }
}
`;
}

export { renderApplicationTs };
