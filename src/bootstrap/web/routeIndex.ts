interface Entry<H> {
	handler: H;
	params: readonly [name: string, position: number][];
}

interface Branch<H> {
	literals: Map<string, Branch<H>>;
	parameter?: Branch<H>;
	exact?: Entry<H>;
	fallback?: Entry<H>;
}

/**
 * Whether the parameters the pattern `route` names decode in the request. For a malformed escape,
 * Bun hands over the text itself or a replacement character: a value with either must be what
 * the URL has in its place. The URL has dropped the dot segments of the path Bun matched.
 */
export function parametersDecode(route: string, request: Request): boolean {
	const params: object = Reflect.get(request, 'params') ?? {};

	if (!Object.values(params).some((value) => /[%\uFFFD]/.test(String(value)))) {
		return true;
	}

	const url = URL.parse(request.url);

	// A malformed Host leaves no absolute URL. The route refuses such a request itself.
	if (!url) {
		return true;
	}

	const parts = url.pathname.split('/');

	try {
		return route
			.split('/')
			.every(
				(part, position) =>
					!part.startsWith(':') ||
					decodeURIComponent(parts[position] ?? '') === Reflect.get(params, part.slice(1)),
			);
	} catch {
		return false;
	}
}

/** A parameter as the handler gets it. One that does not decode is refused after the match. */
function decoded(part: string): string {
	try {
		return decodeURIComponent(part);
	} catch {
		return part;
	}
}

function branch<H>(): Branch<H> {
	return { literals: new Map() };
}

/**
 * Compile callable routes once, for dispatch without a server. Parameter names belong to the
 * selected endpoint, since /:team/posts and /:user/settings can share a parameter edge.
 * A pattern the index cannot match is returned instead.
 */
export function indexRoutes<H>(handlers: Record<string, H>) {
	const root = branch<H>();

	for (const [path, handler] of Object.entries(handlers)) {
		const segments = path.split('/').slice(1);

		let node = root;

		const params: [string, number][] = [];

		const entry = { handler, params };

		for (const [position, part] of segments.entries()) {
			if (part === '*' && position === segments.length - 1) {
				node.fallback = entry;
				break;
			}

			if (/^:[A-Za-z_]\w*$/.test(part)) {
				params.push([part.slice(1), position]);
				node = node.parameter ??= branch<H>();
			} else {
				if (/[:*?()[\]{}\\]/.test(part)) {
					return path;
				}

				let child = node.literals.get(part);

				if (!child) {
					child = branch<H>();
					node.literals.set(part, child);
				}

				node = child;
			}

			if (position === segments.length - 1) {
				node.exact = entry;
			}
		}
	}

	// Try a complete literal match first. A dead end may still match a parameter
	// at the same depth, then a trailing wildcard at the nearest ancestor.
	function match(node: Branch<H>, parts: string[], at: number): Entry<H> | undefined {
		const part = parts[at];

		if (part === undefined) {
			return node.exact;
		}

		const literal = node.literals.get(part);

		return (
			(literal && match(literal, parts, at + 1)) ??
			(part && node.parameter ? match(node.parameter, parts, at + 1) : undefined) ??
			node.fallback
		);
	}

	return (request: Request, pathname: string): H | undefined => {
		const parts = pathname.split('/').slice(1);

		const entry = match(root, parts, 0);

		if (!entry) {
			return undefined;
		}

		// As in Bun, the params are not a plain object.
		const params: Record<string, string> = Object.create(Object.create(null));

		for (const [name, position] of entry.params) {
			params[name] = decoded(parts[position] ?? '');
		}

		Object.defineProperty(request, 'params', { value: params, configurable: true });

		return entry.handler;
	};
}
