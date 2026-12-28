import { AsyncLocalStorage } from 'node:async_hooks';

import type { Middleware } from '../http/middleware';
import {
	currentRequestMeta,
	requestMethod,
	resolveRequestId,
	runWithRequestMeta,
} from '../http/requestMetaContext';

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

function createRequestLoggingMiddleware(logger: LogWriter = appLogger): Middleware {
	return (request: Request, next: () => Promise<Response>) => {
		const meta = currentRequestMeta();

		const method = requestMethod(request);

		const requestId = resolveRequestId(request);

		const logCorrelation = meta.request === request ? (meta.logCorrelation ?? {}) : {};

		const dispatch = () => {
			const transport = currentRequestMeta().transport;

			if (transport && !transport.log) {
				if (Logger.suppressesInfo(logger)) {
					transport.log = skipLog;
				} else {
					const resume = AsyncLocalStorage.snapshot();

					const log = (status: number, durationMs: number, phase?: string) =>
						logger.info('HTTP request completed', {
							method: methods.has(method) ? method : '_OTHER',
							status,
							durationMs,
							...(phase ? { phase } : {}),
						});

					transport.log = (status, durationMs, phase) => resume(log, status, durationMs, phase);
				}
			}

			return next();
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
