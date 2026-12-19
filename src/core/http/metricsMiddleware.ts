import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';

import type { Middleware } from './middleware';
import { currentRequestMeta } from './requestMetaContext';

function createMetricsMiddleware(
	registry: PrometheusRegistry = new PrometheusRegistry(),
): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		const meta = currentRequestMeta();

		const observe = (status: number, durationMs: number) => {
			const labels = {
				method: request.method,
				path: meta.routeTemplate ?? '__unmatched__',
				status: String(status),
			};

			registry.incrementHttpRequest(labels);
			registry.observeHttpDuration(labels, durationMs);
		};

		if (meta.transport) {
			meta.transport.observe ??= observe;

			return next();
		}

		const startedAt = performance.now();

		let response: Response | undefined;

		try {
			response = await next();

			return response;
		} finally {
			observe(response?.status ?? 500, performance.now() - startedAt);
		}
	};
}

export { createMetricsMiddleware };
