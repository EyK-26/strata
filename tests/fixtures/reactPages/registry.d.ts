import type {} from '@getstrata/framework/routes';

/** Only the fixture's own project registers its names: the root program has other registries. */
import type { admin } from './adminRoutes';
import type { web } from './app';

declare module '@getstrata/framework/routes' {
	interface RouteRegistry {
		web: typeof web;
		admin: typeof admin;
	}
}
