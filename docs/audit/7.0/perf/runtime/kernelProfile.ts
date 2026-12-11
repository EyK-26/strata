import { buildApplicationRoutes } from '@getstrata/bootstrap/application';
import { benchDefinition, defineApp } from './appFixture';
console.log = () => {};
const handler = async () => Response.json({ ok: true, at: 1 });
const app = defineApp(benchDefinition({
	routes: (deps: any, modules: any, options: any) =>
		buildApplicationRoutes(deps, [...modules, { name: 'bench', routes: () => ({ '/api/ping': { GET: handler } }) }], options),
}));
const boot = await (app as any).bootstrapApp({ migrate: false });
const route = boot.routes['/api/ping'].GET as (r: Request) => Promise<Response>;
for (let i = 0; i < 30000; i++) await (await route(new Request('http://127.0.0.1/api/ping'))).arrayBuffer();
process.exit(0);
