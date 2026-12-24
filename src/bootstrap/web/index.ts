/**
 * Web-focused bootstrap utilities for HTML and cookie-session apps.
 */

export {
	type CsrfProtectionOptions,
	createCsrfProtection,
} from '@getstrata/core/http/csrfProtection';
export { routeParams, toRouteRequest, wrapSecuredRouteModelByKey } from './routing.ts';
export {
	convertAppRoutesToBunRoutes,
	createWebServer,
	type NativeServerOptions,
	type WebServerOptions,
	type WebServerResponsePolicy,
} from './server.ts';
export {
	CookieSessionAuthManager,
	CookieSessionGuard,
	CookieSessionStore,
	createCookieSessionAuthManager,
	type LoadSessionUser,
	type MapSessionUser,
	type SessionUser,
} from './session.ts';
export { slugify } from './slug.ts';
