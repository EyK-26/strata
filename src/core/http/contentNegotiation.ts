import { currentRequestMeta } from './requestMetaContext';

/**
 * Whether a refusal of the request is written as JSON. The surface of a matched route decides:
 * an API route always, a page as the request asks. Without one an `/api/` path is JSON.
 */
function requestPrefersJson(request?: Request): boolean {
	const { errorFormat } = currentRequestMeta();

	if (!request || errorFormat === 'json') {
		return true;
	}

	// Malformed wire authorities can leave Bun with a relative request URL. Never
	// turn an admission error into a second exception while selecting its format.
	let pathname: string;

	try {
		pathname = new URL(request.url).pathname;
	} catch {
		return true;
	}

	if (errorFormat === undefined && pathname.startsWith('/api/')) {
		return true;
	}

	const accept = request.headers.get('accept')?.toLowerCase() ?? '';

	if (accept.includes('text/html')) {
		return false;
	}

	if (accept.includes('application/json')) {
		return true;
	}

	return false;
}

export { requestPrefersJson };
