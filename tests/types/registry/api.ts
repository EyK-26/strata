import { defineRoutes, get } from '@getstrata/framework/routes';

import { LinkController } from './controller';

const routes = defineRoutes({
	link: get('/links/:id', [LinkController, 'show']),
});

declare module '@getstrata/framework/routes' {
	interface RouteRegistry {
		api: typeof routes;
	}
}

export default routes;
