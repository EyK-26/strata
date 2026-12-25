/** Route declarations: frozen data that needs no kernel, container or callback. */

import type { AppRouteMethodMap, AppRouteValue } from '@getstrata/core/contracts/di';

import { bootRefusal } from '../bootRefusal';

import { isPlain, snapshot } from './snapshot';
import type {
	AssetDeclaration,
	ControllerClass,
	Declaration,
	Exact,
	ExactResource,
	ExtraPaths,
	GroupDeclaration,
	GroupOptions,
	Handler,
	OutputFits,
	ResourceActionNames,
	ResourceController,
	ResourceDeclaration,
	ResourceOptions,
	RouteContext,
	RouteDeclaration,
	RouteOptions,
} from './types';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Where a declaration was written, for `route:show`; absent when the stack does not say. */
function callerOf(boundary: (...args: never[]) => unknown): string | undefined {
	const trace: { stack?: string } = {};

	Error.captureStackTrace(trace, boundary);

	const frame = trace.stack?.split('\n').find((line) => line.trimStart().startsWith('at '));

	return frame?.match(/\(?([^()\s]+:\d+):\d+\)?$/)?.[1];
}

/** `Lead` is what comes before the path: the methods of `match`, nothing for a verb. */
type Verb<Lead extends unknown[] = [], Verbs extends string = string> = <
	const Path extends string,
	Name extends string,
	const Options extends RouteOptions = Record<never, never>,
>(
	...args: [
		...Lead,
		path: Path,
		handler: Handler<RouteContext<Path, NoInfer<Options>>, Name>,
		options?: Options & Exact<Options, RouteOptions> & RouteOptions & OutputFits<NoInfer<Options>>,
	]
) => RouteDeclaration<Path, NoInfer<Name>, Options, Verbs>;

function route<Path extends string, Name extends string, Options, Verbs extends string>(
	methods: readonly Method[],
	path: Path,
	handler: unknown,
	options: RouteOptions = {},
	source: string | undefined,
): RouteDeclaration<Path, Name, Options, Verbs> {
	return Object.freeze({
		kind: 'route' as const,
		methods: snapshot(methods),
		path,
		handler: snapshot(handler),
		options: snapshot(options),
		source,
	});
}

/** One handler for several methods. */
const match: Verb<[methods: readonly Method[]], Method> = (methods, path, handler, options) =>
	route(methods, path, handler, options, callerOf(match));

function verb<const Name extends Method>(method: Name): Verb<[], Name> {
	const declare: Verb<[], Name> = (path, handler, options) =>
		route([method], path, handler, options, callerOf(declare));

	return declare;
}

const get = verb('GET');

const post = verb('POST');

const put = verb('PUT');

const patch = verb('PATCH');

const del = verb('DELETE');

/** The conventional actions of one model, named after the last path segment. */
function resource<const Path extends string, Instance extends object, const Options extends object>(
	path: Path,
	controller: ControllerClass<Instance> &
		ControllerClass<NoInfer<ResourceController<Options, Path>>>,
	options: Options & ExactResource<Options> & ResourceOptions & OutputFits<NoInfer<Options>>,
): ResourceDeclaration<
	Path,
	ResourceActionNames<Instance, Options>,
	ExtraPaths<Options>,
	Pick<Options, ('input' | 'routes') & keyof Options>
> {
	return Object.freeze({
		kind: 'resource' as const,
		path,
		controller,
		options: snapshot(options),
		source: callerOf(resource),
	});
}

/** Routes that share access rules and, optionally, a path prefix. */
function group<const Prefix extends string = '', const Routes extends object = object>(
	options: GroupOptions & { readonly prefix?: Prefix },
	routes: Routes & Readonly<Record<keyof Routes, Declaration>>,
): GroupDeclaration<Prefix, Routes>;
function group(
	options: GroupOptions,
	routes: Readonly<Record<string, Declaration>>,
): GroupDeclaration {
	if (!isPlain(options)) {
		throw bootRefusal('group(options, routes): options are a plain object, {} for none.');
	}

	return Object.freeze({
		kind: 'group' as const,
		prefix: options.prefix ?? '',
		options: snapshot(options),
		routes: snapshot(routes),
	});
}

/** A value the transport serves itself: an HTML bundle, a file, a directory or a response. */
function asset<const Path extends string>(
	path: Path,
	value: Exclude<AppRouteValue, false | ((...args: never[]) => unknown) | AppRouteMethodMap>,
): AssetDeclaration<Path> {
	return Object.freeze({
		kind: 'asset' as const,
		path,
		value: snapshot(value),
		source: callerOf(asset),
	});
}

export type { Method };
export { asset, del, get, group, match, patch, post, put, resource };
