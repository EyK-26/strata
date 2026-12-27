import type { FrameworkText } from '../language/translate';
import { htmlErrorResponse } from '../view/webErrorView';

import { requestPrefersJson } from './contentNegotiation';
import { currentRequestMeta } from './requestMetaContext';
import { refusalResponse } from './response';

async function tooManyRequestsResponse(
	request: Request,
	message: FrameworkText,
	decaySeconds: number,
): Promise<Response> {
	const retryAfter = { 'retry-after': String(decaySeconds) };

	if (
		currentRequestMeta().errorFormat === 'json' ||
		requestPrefersJson(request) ||
		!(currentRequestMeta().viewsEnabled ?? false)
	) {
		const response = refusalResponse(429, message, undefined, request);

		response.headers.set('retry-after', retryAfter['retry-after']);

		return response;
	}

	const html = await htmlErrorResponse({
		status: 429,
		title: 'Too Many Requests',
		message,
		request,
	});

	const headers = new Headers(html.headers);

	headers.set('retry-after', String(decaySeconds));

	return new Response(html.body, { status: 429, headers });
}

export { tooManyRequestsResponse };
