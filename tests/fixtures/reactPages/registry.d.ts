/** Only the fixture's own project registers its names: the root program has other registries. */
import type { admin } from './adminRoutes';
import type { web } from './app';

declare module '@getstrata/bootstrap/routes' {
	interface RouteRegistry {
		web: typeof web;
		admin: typeof admin;
	}
}
