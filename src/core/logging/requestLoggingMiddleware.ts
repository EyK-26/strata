import type { Middleware } from '@getstrata/core/http/middleware';
import {
	currentRequestMeta,
	resolveRequestId,
	runWithRequestMeta,
} from '@getstrata/core/http/requestMetaContext';

import { appLogger, type LogWriter, runWithLogger } from './logger';

const methods = new Set([
	'GET',
	'POST',
	'PUT',
	'PATCH',
	'DELETE',
	'HEAD',
	'OPTIONS',
	'CONNECT',
	'TRACE',
]);

function createRequestLoggingMiddleware(logger: LogWriter = appLogger): Middleware {
	return async (request: Request, next: () => Promise<Response>) => {
		const meta = currentRequestMeta();

		const requestId = resolveRequestId(request);

		const logCorrelation = meta.request === request ? (meta.logCorrelation ?? {}) : {};

		return await runWithLogger(logger, () =>
			runWithRequestMeta(
				{
					...meta,
					userAgent: request.headers.get('user-agent'),
					request,
					requestId,
					logCorrelation,
				},
				async () => {
					const startedAt = performance.now();

					const response = await next();

					const durationMs = Math.round(performance.now() - startedAt);

					logger.info('HTTP request completed', {
						method: methods.has(request.method) ? request.method : '_OTHER',
						status: response.status,
						durationMs,
					});

					return response;
				},
			),
		);
	};
}

export { createRequestLoggingMiddleware };
