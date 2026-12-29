import {
	type CorsOptions,
	createCorsPreflight,
	createCorsResponseHeaders,
} from '../../src/core/http/corsMiddleware';

/** What a server does: a preflight has an answer of its own, every other answer takes the headers. */
export function corsAnswers(options?: CorsOptions) {
	const preflight = createCorsPreflight(options);

	const applyHeaders = createCorsResponseHeaders(options);

	return async (request: Request, handler: () => Promise<Response>): Promise<Response> => {
		if (request.method === 'OPTIONS') {
			return preflight(request);
		}

		const response = await handler();

		applyHeaders(request, response.headers);

		return response;
	};
}
