import { PrometheusRegistry } from '../metrics/prometheus';

import type { Middleware } from './middleware';
import { currentRequestMeta, requestMethod } from './requestMetaContext';

function createMetricsMiddleware(
	registry: PrometheusRegistry = new PrometheusRegistry(),
): Middleware {
	return (request: Request, next: () => Promise<Response>) => {
		const meta = currentRequestMeta();

		if (meta.transport) {
			meta.transport.observe ??= (status, durationMs) => {
				const labels = {
					method: requestMethod(request),
					path: meta.routeTemplate ?? '__unmatched__',
					status: String(status),
				};

				registry.recordHttpRequest(labels, durationMs);
			};
		}

		return next();
	};
}

export { createMetricsMiddleware };
