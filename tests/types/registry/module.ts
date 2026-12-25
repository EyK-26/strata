/** A module whose keys start with its name lists them as `web:<module>` and `api:<module>`. */
import type { UrlFor } from '@getstrata/bootstrap/routes';
import { defineRoutes, get } from '@getstrata/framework/routes';

const api = defineRoutes({ 'tasks.index': get('/tasks', () => null) });

const web = defineRoutes({ 'tasks.edit': get('/tasks/:task', () => null) });

declare module '@getstrata/framework/routes' {
	interface RouteRegistry {
		'api:tasks': typeof api;
		'web:tasks': typeof web;
	}
}

export function links(url: UrlFor) {
	// @ts-expect-error The module name is not added a second time.
	url('tasks.tasks.edit', { task: 1 });
	// @ts-expect-error An API name starts with `api.`.
	url('tasks.index');

	return [url('api.tasks.index'), url('tasks.edit', { task: 1 })];
}
