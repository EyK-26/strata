import { createBodyLimit } from '#core/http/bodySizeLimitMiddleware';

/** The transport's body limit as a middleware over a request no socket framed. */
export function bodyLimit(maxBytes?: number, onRejected?: Parameters<typeof createBodyLimit>[1]) {
	const limit = createBodyLimit(maxBytes, onRejected);

	return (request: Request, next: () => Promise<Response>) => limit(request, next, false);
}
