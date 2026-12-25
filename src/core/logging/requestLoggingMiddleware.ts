import { AsyncLocalStorage } from 'node:async_hooks';

import type { Middleware } from '@getstrata/core/http/middleware';
import {
	currentRequestMeta,
	requestMethod,
	resolveRequestId,
	runWithRequestMeta,
} from '@getstrata/core/http/requestMetaContext';

import { appLogger, Logger, type LogWriter, runWithLogger } from './logger';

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

// Claim the transport receipt so it does not fall back to another writer.
const skipLog = () => {};

async function logCompletion(
	next: () => Promise<Response>,
	log: (status: number, durationMs: number) => void,
): Promise<Response> {
	const startedAt = performance.now();

	const response = await next();

	const durationMs = Math.round(performance.now() - startedAt);

	log(response.status, durationMs);

	return response;
}

function createRequestLoggingMiddleware(logger: LogWriter = appLogger): Middleware {
	return (request: Request, next: () => Promise<Response>) => {
		const meta = currentRequestMeta();

		const method = requestMethod(request);

		const requestId = resolveRequestId(request);

		const logCorrelation = meta.request === request ? (meta.logCorrelation ?? {}) : {};

		const dispatch = () => {
			const transport = currentRequestMeta().transport;

			const log = (status: number, durationMs: number, phase?: string) =>
				logger.info('HTTP request completed', {
					method: methods.has(method) ? method : '_OTHER',
					status,
					durationMs,
					...(phase ? { phase } : {}),
				});

			if (transport) {
				if (!transport.log) {
					if (Logger.suppressesInfo(logger)) {
						transport.log = skipLog;
					} else {
						const resume = AsyncLocalStorage.snapshot();

						transport.log = (status, durationMs, phase) => resume(log, status, durationMs, phase);
					}
				}

				return next();
			}

			return logCompletion(next, log);
		};

		return runWithLogger(logger, () =>
			meta.request === request &&
			meta.logCorrelation &&
			meta.requestId === requestId &&
			meta.userAgent === request.headers.get('user-agent')
				? dispatch()
				: runWithRequestMeta(
						{
							...meta,
							userAgent: request.headers.get('user-agent'),
							request,
							requestId,
							logCorrelation,
						},
						dispatch,
					),
		);
	};
}

export { createRequestLoggingMiddleware };
