/** A routes file that registers its names while its controller uses them. */
import { defineRoutes, get } from '@getstrata/bootstrap/routes';

import { LinkController } from './controller';

const routes = defineRoutes({
	link: get('/links/:id', [LinkController, 'show']),
});

declare module '@getstrata/bootstrap/routes' {
	interface RouteRegistry {
		web: typeof routes;
	}
}

export default routes;
