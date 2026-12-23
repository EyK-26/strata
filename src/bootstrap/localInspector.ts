import { DB } from '@getstrata/core/database/model';
import type { Middleware } from '@getstrata/core/http/middleware';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';

type Observation = Readonly<{
	method: string;
	route: string;
	status: number;
	durationMs: number;
	queries?: Readonly<{ count: number; durationMs: number }>;
}>;

const inspect = Symbol('strata.local-inspection');

export interface LocalInspector {
	snapshot(): readonly Observation[];
	dashboard(): string;
	clear(): void;
	readonly [inspect]: Middleware;
}

/** One bounded ring per explicit owner. No URL, headers, IDs, exception, SQL or values. */
export function createLocalInspector({
	capacity = 50,
	queries = false,
}: { capacity?: number; queries?: boolean } = {}): LocalInspector {
	if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1000) {
		throw new RangeError('Inspector capacity must be an integer from 1 through 1000.');
	}

	const history: Observation[] = [];

	let cursor = 0;

	const snapshot = () => Object.freeze([...history.slice(cursor), ...history.slice(0, cursor)]);

	const middleware: Middleware = (request, next) => {
		const { routeTemplate, transport } = currentRequestMeta();

		const route = (routeTemplate ?? '__unmatched__')
			.slice(0, 256)
			.replace(/[?#].*$/, '')
			.replace(/[^\x20-\x7e]/g, '?');

		const method = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)$/.test(request.method)
			? request.method
			: 'OTHER';

		const run = async (read?: () => Observation['queries']) => {
			const record = (status: number, durationMs: number) => {
				history[cursor] = Object.freeze({
					method,
					route,
					status,
					durationMs,
					...(read ? { queries: read() } : {}),
				});
				cursor = (cursor + 1) % capacity;
			};

			// The transport owns final status and duration, including timeouts and disconnects.
			// Its existing metrics observer must still receive the same single completion.
			if (transport) {
				const metrics = transport.observe;

				transport.observe = (status, durationMs) => {
					metrics?.(status, durationMs);
					record(status, durationMs);
				};

				return next();
			}

			const started = performance.now();

			let response: Response | undefined;

			try {
				response = await next();

				return response;
			} finally {
				record(response?.status ?? 500, performance.now() - started);
			}
		};

		return queries ? DB.withQueryMetrics(run) : run();
	};

	return Object.freeze({
		[inspect]: middleware,
		snapshot,
		clear() {
			history.length = 0;
			cursor = 0;
		},
		dashboard() {
			return [
				'STATUS  HTTP ms  QUERIES  SQL ms  ROUTE',
				...snapshot().map(({ method, route, status, durationMs, queries }) =>
					[
						String(status).padStart(6),
						durationMs.toFixed(2).padStart(7),
						String(queries?.count ?? '-').padStart(7),
						(queries?.durationMs.toFixed(2) ?? '-').padStart(6),
						method,
						route,
					].join('  '),
				),
			].join('\n');
		},
	});
}

export function inspectionMiddleware(inspector: LocalInspector): Middleware {
	return inspector[inspect];
}
