import type { AppRouteDeclarations, AppRouteMethod } from '@getstrata/core/contracts/di';

import type { HttpKernel, HttpRouteOptions } from './httpKernel';
import { assertRouteAbilities, readHttpRoutePolicy } from './httpRoutePolicy';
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

interface Definition {
	readonly path: string;
	readonly method: AppRouteMethod;
	readonly options?: never;
	readonly routes?: never;
	readonly prefix?: never;
}

type Defaults = Pick<HttpRouteOptions, 'auth' | 'surface' | 'middleware' | 'ability' | 'admin'>;

interface Branch {
	readonly method?: never;
	readonly path?: never;
	readonly prefix?: string;
	readonly options?: Defaults;
	readonly routes: Paths;
}

interface Paths {
	readonly [name: string]: Definition | Branch;
}

type Catalog<
	D extends Paths,
	Name extends string = '',
	Base extends string = '',
> = string extends keyof D
	? { name: string; path: string }
	: {
			[K in keyof D & (string | number)]: D[K] extends Definition
				? { name: `${Name}${K}`; path: `${Base}${D[K]['path']}` }
				: D[K] extends Branch
					? Catalog<
							D[K]['routes'],
							`${Name}${K}.`,
							`${Base}${D[K]['prefix'] extends string ? D[K]['prefix'] : ''}`
						>
					: never;
		}[keyof D & (string | number)];

type Templates<C extends { name: string; path: string }> = { [R in C as R['name']]: R['path'] };

type Endpoint = BusinessRouteHandler | { handle: BusinessRouteHandler; options?: HttpRouteOptions };

function defaults(options: Defaults = {}): Defaults {
	const captured = { ...options };

	for (const key of Object.keys(captured)) {
		if (!['auth', 'surface', 'middleware', 'ability', 'admin'].includes(key)) {
			throw new TypeError(`Unsupported group option "${key}".`);
		}
	}

	return captured;
}

/** Compose once at registration. A nested group cannot replace its parent's access checks. */
function inherit(parent: Defaults, child: HttpRouteOptions = {}): HttpRouteOptions {
	if (
		parent.auth !== undefined &&
		child.auth !== undefined &&
		parent.auth !== child.auth &&
		!(parent.auth === 'required' && child.auth === 'verified')
	) {
		throw new TypeError('Conflicting route group authentication.');
	}

	for (const key of ['surface', 'ability', 'admin'] as const) {
		if (parent[key] !== undefined && child[key] !== undefined && parent[key] !== child[key]) {
			throw new TypeError(`Conflicting route group ${key}.`);
		}
	}

	const auth = child.auth ?? parent.auth;

	const admin = parent.admin ?? child.admin;

	const ability = parent.ability ?? child.ability;

	if (auth === 'guest' && (admin || ability !== undefined)) {
		throw new TypeError('Guest routes cannot require administrator access or an ability.');
	}

	if (parent.auth === 'public-read' && child.allowAnonymous) {
		throw new TypeError('Cannot override group public-read policy.');
	}

	return {
		...child,
		auth,
		surface: parent.surface ?? child.surface,
		ability,
		admin,
		middleware: [...(parent.middleware ?? []), ...(child.middleware ?? [])],
	};
}

/** All templates are compiled once and shared by reverse routing and registration. */
export function defineRoutes<const D extends Paths>(definitions: D, prefix = '') {
	if (prefix && !/^([/][a-zA-Z0-9_~-]+)+$/.test(prefix)) {
		throw new Error('Invalid route prefix.');
	}

	type PathsByName = Templates<Catalog<D>>;

	type Names = string & keyof PathsByName;

	type Args<N extends Names> = Params<PathsByName[N] & string>;

	const plans = new Map<
		string,
		{ method: AppRouteMethod; path: string; parts: string[]; keys: Set<string>; options: Defaults }
	>();

	const seen = new Set<string>();

	const active = new Set<Paths>();

	function collect(tree: Paths, namespace: string, base: string, options: Defaults) {
		if (active.has(tree)) {
			throw new Error('Cyclic route group.');
		}

		active.add(tree);
		for (const [key, node] of Object.entries(tree)) {
			const name = namespace + key;

			const branch = node.routes !== undefined;

			if (!key || (!branch && plans.has(name))) {
				throw new Error('Empty or duplicate route name.');
			}

			const fields = branch ? ['prefix', 'options', 'routes'] : ['method', 'path'];

			if (Object.keys(node).some((field) => !fields.includes(field))) {
				throw new TypeError('Invalid named route declaration.');
			}

			if (branch) {
				const part = node.prefix ?? '';

				if (part !== '' && (!part.startsWith('/') || part.endsWith('/'))) {
					throw new Error('Invalid route group prefix.');
				}

				collect(node.routes, `${name}.`, base + part, inherit(options, defaults(node.options)));
				continue;
			}

			const { path: suffix, method } = node;

			const path = base && suffix === '/' ? base : base + suffix;

			if (!isRouteMethod(method) || !suffix.startsWith('/')) {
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
			plans.set(name, { path, method, parts, keys, options });
		}

		active.delete(tree);
	}

	collect(definitions, '', prefix, {});

	function url<N extends Names>(name: N, ...args: Args<N>) {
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

	function redirect<N extends Names>(name: N, ...args: Args<N>) {
		return new Response(null, { status: 303, headers: { Location: url(name, ...args) } });
	}

	function group(
		kernel: HttpKernel,
		endpoints: Readonly<Record<Names, Endpoint>>,
		root: Defaults = {},
	) {
		const routes: Record<string, Partial<Record<AppRouteMethod, BusinessRouteHandler>>> = {};

		const bindings: Readonly<Record<string, Endpoint>> = endpoints;

		const outer = defaults(root);

		for (const [name, plan] of plans) {
			const entry = Object.hasOwn(bindings, name) ? bindings[name] : undefined;

			if (!entry) {
				throw new Error(`Missing handler for route "${name}".`);
			}

			const { handle, options } =
				typeof entry === 'function' ? { handle: entry, options: undefined } : entry;

			if (readHttpRoutePolicy(handle)) {
				throw new TypeError(`Pass an unwrapped handler for route "${name}".`);
			}

			const shared = inherit(outer, plan.options);

			const merged = options ? inherit(shared, { ...options }) : shared;

			assertRouteAbilities(merged, `${plan.method} ${plan.path}`);

			const handler = kernel.route(handle, merged);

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
