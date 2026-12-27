/** Declare an application's routes: `src/routes/api.ts`, `src/routes/web.ts` and modules. */
export type { ModuleServices } from './contracts';
export type { Method } from './router/declare';
export { asset, del, get, group, match, patch, post, put, resource } from './router/declare';
export { defineRoutes } from './router/define';
export type {
	AccessOptions,
	ActionOptions,
	CacheOptions,
	Context,
	ContextShape,
	ControllerClass,
	Declaration,
	GroupOptions,
	ParentOption,
	ResourceAction,
	ResourceOptions,
	RouteOptions,
	RouteRegistry,
	Routes,
	RouteSet,
	RouteTree,
	AbsoluteUrlFor,
	SignedUrlFor,
	UrlFor,
	ViewOptions,
} from './router/types';
export { redirect, view } from './router/values';
