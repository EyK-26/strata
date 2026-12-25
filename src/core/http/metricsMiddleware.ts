import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';

import type { Middleware } from './middleware';
import { currentRequestMeta, requestMethod } from './requestMetaContext';

function createMetricsMiddleware(
	registry: PrometheusRegistry = new PrometheusRegistry(),
): Middleware {
	return (request: Request, next: () => Promise<Response>) => {
		const meta = currentRequestMeta();

		const observe = (status: number, durationMs: number) => {
			const labels = {
				method: requestMethod(request),
				path: meta.routeTemplate ?? '__unmatched__',
				status: String(status),
			};

			registry.recordHttpRequest(labels, durationMs);
		};

		if (meta.transport) {
			meta.transport.observe ??= observe;

			return next();
		}

		return observeCompletion(next, observe);
	};
}

async function observeCompletion(
	next: () => Promise<Response>,
	observe: (status: number, durationMs: number) => void,
): Promise<Response> {
	const startedAt = performance.now();

	let response: Response | undefined;

	try {
		response = await next();

		return response;
	} finally {
		observe(response?.status ?? 500, performance.now() - startedAt);
	}
}

export { createMetricsMiddleware };
