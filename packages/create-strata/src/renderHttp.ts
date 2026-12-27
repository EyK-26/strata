import type { StarterFeaturePlan } from './featurePlan.ts';

const API_ROUTES = `import { defineRoutes } from "@getstrata/framework/routes";

/** Your API endpoints. Account routes come from config/auth.ts. */
export default defineRoutes({});
`;

function renderWebRoutes(auth: boolean): string {
	return `import { t } from "@getstrata/framework/language";
import { defineRoutes, get, view } from "@getstrata/framework/routes";
import Home from "../../resources/js/pages/home.tsx";

// Made per request, in its language.
const layout = () => ({
  title: t("Welcome"),
  description: t("Welcome to your Strata app. Edit resources/js/pages/home.tsx to make it your own."),
});

/** Your browser endpoints. Account routes come from config/auth.ts. */
export default defineRoutes({
  home: get("/", ${auth ? '({ visitor }) => view(Home, { signedIn: visitor !== null }, { layout: layout() })' : '() => view(Home, {}, { layout: layout() })'}),
});
`;
}

/** The application's route files; only an application with pages has web routes. */
export function renderHttpFiles(plan: StarterFeaturePlan): Readonly<Record<string, string>> {
	return {
		'routes/api.ts': API_ROUTES,
		...(plan.decisions.serverViews
			? { 'routes/web.ts': renderWebRoutes(plan.decisions.htmlAuth) }
			: {}),
	};
}
