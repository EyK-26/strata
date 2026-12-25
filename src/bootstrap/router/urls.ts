/** Path templates and reverse routing, shared by every place that names a route. */
type RouteValue = string | number;

interface PathTemplate {
	readonly parts: readonly string[];
	readonly keys: ReadonlySet<string>;
}

/** `:name` segments are parameters; every other segment is literal URL text. */
function parsePathTemplate(path: string): PathTemplate {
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

	return { parts, keys };
}

/** A path below a prefix; the prefix itself stands for `/`. */
function joinRoutePath(prefix: string, path: string): string {
	return prefix && path === '/' ? prefix : prefix + path;
}

/** Fill a template; missing, unexpected and unsafe segment values are refused. */
function buildRouteUrl(
	{ parts, keys }: PathTemplate,
	params: Readonly<Record<string, RouteValue>>,
	name: string,
): string {
	const unexpected = Object.keys(params).find((key) => !keys.has(key));

	if (unexpected !== undefined) {
		throw new Error(`Route "${name}": unexpected route parameter "${unexpected}".`);
	}

	return (
		'/' +
		parts
			.map((part) => {
				if (!part.startsWith(':')) {
					return part;
				}

				const key = part.slice(1);

				const value = Object.hasOwn(params, key) ? params[key] : undefined;

				if (typeof value !== 'string' && !Number.isFinite(value)) {
					throw new Error(`Route "${name}": missing or invalid route parameter "${key}".`);
				}

				const text = String(value);

				if (!text || text === '.' || text === '..' || /[/\\\p{Cc}]/u.test(text)) {
					throw new Error(`Route "${name}": invalid route parameter "${key}".`);
				}

				return encodeURIComponent(text);
			})
			.join('/')
	);
}

export type { PathTemplate, RouteValue };
export { buildRouteUrl, joinRoutePath, parsePathTemplate };
