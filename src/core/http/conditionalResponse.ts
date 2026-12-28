import { applyConditionalGet, etagFromJsonText } from './etag';

type JsonResponsePolicy = Readonly<{ etagEnabled: boolean }>;

function conditionalJsonResponse(
	request: Request | undefined,
	data: unknown,
	policy: JsonResponsePolicy,
	init: ResponseInit = {},
): Response {
	if (
		!request ||
		!policy.etagEnabled ||
		(init.status ?? 200) !== 200 ||
		!['GET', 'HEAD'].includes(request.method)
	) {
		return Response.json(data, init);
	}

	const text = JSON.stringify(data);

	if (text === undefined) {
		throw new TypeError('Value is not JSON serializable.');
	}

	const { headers } = new Response(null, init);

	if (!headers.has('content-type')) {
		headers.set('Content-Type', 'application/json');
	}

	return applyConditionalGet(
		request,
		new Response(request.method === 'HEAD' ? null : text, { ...init, headers }),
		headers.get('etag') ?? etagFromJsonText(text),
	);
}

export type { JsonResponsePolicy };
export { conditionalJsonResponse };
