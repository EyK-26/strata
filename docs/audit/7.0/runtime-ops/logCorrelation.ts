// Proof: the framework's 500 log line carries no request id, trace id, tenant or route
// even though all are in async context; caller context can overwrite level/message; Error
// objects passed as context serialize to {}.
import { composeMiddleware, requestIdMiddleware } from '/home/user/strata/src/core/http/middleware.ts';
import { createJsonErrorMiddleware } from '/home/user/strata/src/core/http/response.ts';
import { createRequestLoggingMiddleware } from '/home/user/strata/src/core/logging/requestLoggingMiddleware.ts';
import { runWithTraceContext } from '/home/user/strata/src/core/tracing/traceContext.ts';
import { appLogger } from '/home/user/strata/src/core/logging/logger.ts';

const lines: string[] = [];
const capture = (...args: unknown[]) => lines.push(args.map(String).join(' '));
console.log = capture; console.error = capture;
const handler = composeMiddleware(createRequestLoggingMiddleware(), requestIdMiddleware, createJsonErrorMiddleware())(
	async () => { throw new Error('boom: duplicate key value violates unique constraint'); },
);
const response = await runWithTraceContext({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' }, () =>
	handler(new Request('http://app.test/api/orders', { headers: { 'x-request-id': 'req-123' } })),
);
appLogger.info('order placed', { level: 'error', message: 'spoofed', err: new Error('lost details') });
process.stdout.write(`status ${response.status} x-request-id=${response.headers.get('x-request-id')}\n${lines.join('\n')}\n`);
