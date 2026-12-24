import { defineRoutes, get } from '@getstrata/bootstrap/routes';

import { LinkController } from './controller';

const routes = defineRoutes({
	link: get('/links/:id', [LinkController, 'show']),
});

declare module '@getstrata/bootstrap/routes' {
	interface RouteRegistry {
		api: typeof routes;
	}
}

export default routes;
