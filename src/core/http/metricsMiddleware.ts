import { PrometheusRegistry } from '@getstrata/core/metrics/prometheus';

import type { Middleware } from './middleware';
import { currentRequestMeta } from './requestMetaContext';

function createMetricsMiddleware(
	registry: PrometheusRegistry = new PrometheusRegistry(),
): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		const startedAt = performance.now();

		let response: Response | undefined;

		try {
			response = await next();

			return response;
		} finally {
			const labels = {
				method: request.method,
				path: currentRequestMeta().routeTemplate ?? '__unmatched__',
				status: String(response?.status ?? 500),
			};

			registry.incrementHttpRequest(labels);
			registry.observeHttpDuration(labels, performance.now() - startedAt);
		}
	};
}

export { createMetricsMiddleware };
