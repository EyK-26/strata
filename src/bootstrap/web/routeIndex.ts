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

/** What the index answers for a path it routes whose parameters do not decode. */
export const UNDECODABLE: unique symbol = Symbol('undecodable route parameters');

function branch<H>(): Branch<H> {
	return { literals: new Map() };
}

/**
 * Compile callable routes once. Parameter names belong to the selected endpoint,
 * since /:team/posts and /:user/settings can share a parameter edge.
 * An unsupported native pattern leaves the entire map to Bun.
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

	return (request: Request, pathname: string): H | typeof UNDECODABLE | undefined => {
		const parts = pathname.split('/').slice(1);

		const entry = match(root, parts, 0);

		if (!entry) {
			return undefined;
		}

		// As in Bun, the params are not a plain object.
		const params: Record<string, string> = Object.create(Object.create(null));

		try {
			for (const [name, position] of entry.params) {
				params[name] = decodeURIComponent(parts[position] ?? '');
			}
		} catch {
			return UNDECODABLE;
		}
		Object.defineProperty(request, 'params', { value: params, configurable: true });

		return entry.handler;
	};
}
