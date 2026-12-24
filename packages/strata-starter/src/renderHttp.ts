import type { StarterFeaturePlan } from './featurePlan.ts';

const API_ROUTES = `import { defineRoutes } from "@getstrata/bootstrap/routes";

/** Your API endpoints. Account routes come from config/auth.ts. */
export default defineRoutes({});
`;

const WEB_ROUTES = `import { defineRoutes } from "@getstrata/bootstrap/routes";

/** Your browser endpoints. Account routes come from config/auth.ts. */
export default defineRoutes({});
`;

const HOME_WEB_ROUTES = `import { defineRoutes, get, view } from "@getstrata/bootstrap/routes";

const layout = {
  title: "Welcome",
  description: "Welcome to your Strata app. Edit resources/js/Pages/Home.tsx to make it your own.",
};

/** Your browser endpoints. Account routes come from config/auth.ts. */
export default defineRoutes({
  home: get("/", () => view("home", { layout })),
});
`;

/** The application's two route files. */
export function renderHttpFiles(plan: StarterFeaturePlan): Readonly<Record<string, string>> {
	return {
		'routes/api.ts': API_ROUTES,
		'routes/web.ts': plan.decisions.serverViews ? HOME_WEB_ROUTES : WEB_ROUTES,
	};
}
