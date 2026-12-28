import type { CommandInput, StrataAppConfig } from '../types.ts';

import { appRelativePath, scaffoldNameParts, writeScaffoldFiles } from './scaffoldFile';
import { toKebabCase } from './utils';

/** A module with no routes yet; discovery registers it, and `url()` checks the names it declares. */
function renderModule(slug: string): string {
	return `import type { AppModule } from "@getstrata/framework/application";
import { defineRoutes } from "@getstrata/framework/routes";

const routes = defineRoutes({});

const module: AppModule = {
  name: "${slug}",
  routes,
};

export default module;

// url(), route() and useForm check these names.
declare module "@getstrata/framework/routes" {
  interface RouteRegistry {
    "api:${slug}": typeof routes;
  }
}
`;
}

async function run(_app: StrataAppConfig, { args }: CommandInput): Promise<void> {
	const slug = toKebabCase(scaffoldNameParts(args.Name, 'make:module').join('/'));

	const segments = ['src', 'modules', slug, 'index.ts'];

	await writeScaffoldFiles([{ segments, content: renderModule(slug), label: 'Module' }]);
	console.log(`Created module: ${appRelativePath(segments.join('/'))}`);
}

export { run };
