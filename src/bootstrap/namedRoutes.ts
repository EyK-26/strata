import type { AppRouteDeclarations, AppRouteMethod } from '@getstrata/core/contracts/di';

import type { HttpKernel, HttpRouteOptions } from './httpKernel';
import type { BusinessRouteHandler } from './persistenceContracts';
import { compileRoutePlan } from './routeCompiler';
import { isRouteMethod } from './routeValues';

type Parameter<S extends string> = S extends `:${infer K}` ? K : never;

type Keys<S extends string> = S extends `${infer F}/${infer R}`
	? Parameter<F> | Keys<R>
	: Parameter<S>;

type Value = string | number;

type Params<S extends string> = [Keys<S>] extends [never]
	? []
	: [values: Readonly<Record<Keys<S>, Value>>];

type Definition = { readonly path: string; readonly method: AppRouteMethod };

type Paths = Readonly<Record<string, Definition>>;

type Endpoint =
	| BusinessRouteHandler
	| {
			handle: BusinessRouteHandler;
			options?: Omit<HttpRouteOptions, 'auth' | 'surface' | 'middleware'>;
	  };

/** All templates are compiled once and shared by reverse routing and registration. */
export function defineRoutes<const D extends Paths>(definitions: D, prefix = '') {
	if (prefix && !/^([/][a-zA-Z0-9_~-]+)+$/.test(prefix)) {
		throw new Error('Invalid route prefix.');
	}

	const plans = new Map<
		string,
		{ method: AppRouteMethod; path: string; parts: string[]; keys: Set<string> }
	>();

	const seen = new Set<string>();

	for (const [name, { path: suffix, method }] of Object.entries(definitions)) {
		const path = prefix && suffix === '/' ? prefix : prefix + suffix;

		if (!name || !isRouteMethod(method) || !suffix.startsWith('/')) {
			throw new Error('Invalid named route.');
		}

		const parts = path.slice(1).split('/');

		const keys = new Set<string>();

		for (const part of parts) {
			if (path === '/') {
				break;
			}

			if (/^:[a-zA-Z_]\w*$/.test(part)) {
				if (keys.has(part.slice(1))) {
					throw new Error('Duplicate route parameter.');
				}

				keys.add(part.slice(1));
			} else if (!/^[a-zA-Z0-9.~_-]+$/.test(part) || part === '.' || part === '..') {
				throw new Error('Invalid route segment.');
			}
		}

		const shape = method + ' ' + path.replace(/:\w+/g, ':');

		if (seen.has(shape)) {
			throw new Error('Duplicate route.');
		}

		seen.add(shape);
		plans.set(name, { path, method, parts, keys });
	}

	function url<N extends keyof D & string>(name: N, ...args: Params<D[N]['path']>) {
		const plan = plans.get(name);

		if (!plan) {
			throw new Error('Unknown route.');
		}

		const params: Readonly<Record<string, Value>> = args[0] ?? {};

		if (Object.keys(params).some((k) => !plan.keys.has(k))) {
			throw new Error('Unexpected route parameter.');
		}

		return (
			'/' +
			plan.parts
				.map((part) => {
					if (!part.startsWith(':')) {
						return part;
					}

					const key = part.slice(1);

					const v = Object.hasOwn(params, key) ? params[key] : undefined;

					if (typeof v !== 'string' && !Number.isFinite(v)) {
						throw new Error('Missing or invalid route parameter.');
					}

					const str = String(v);

					if (!str || str === '.' || str === '..' || /[/\\\p{Cc}]/u.test(str)) {
						throw new Error('Invalid route parameter.');
					}

					return encodeURIComponent(str);
				})
				.join('/')
		);
	}

	function redirect<N extends keyof D & string>(name: N, ...args: Params<D[N]['path']>) {
		return new Response(null, { status: 303, headers: { Location: url(name, ...args) } });
	}

	function group(
		kernel: HttpKernel,
		endpoints: { [N in keyof D]: Endpoint },
		defaults: Pick<HttpRouteOptions, 'auth' | 'surface' | 'middleware'> = {},
	) {
		const routes: Record<string, Partial<Record<AppRouteMethod, BusinessRouteHandler>>> = {};

		for (const [name, plan] of plans) {
			const entry = Object.hasOwn(endpoints, name) ? endpoints[name] : undefined;

			if (!entry) {
				throw new Error(`Missing handler for route "${name}".`);
			}

			const handler =
				typeof entry === 'function'
					? kernel.route(entry, defaults)
					: kernel.route(entry.handle, { ...entry.options, ...defaults });

			const methods = routes[plan.path] ?? {};

			methods[plan.method] = handler;
			routes[plan.path] = methods;
		}

		return compileRoutePlan([
			{ name: 'named routes', routes: routes satisfies AppRouteDeclarations },
		]).routes;
	}

	return Object.freeze({ url, redirect, group });
}
