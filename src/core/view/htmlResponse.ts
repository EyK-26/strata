import { sanitizeInternalPath } from '../http/safeInternalPath';

function htmlResponse(html: string, init: { status?: number; statusText?: string } = {}): Response {
	return new Response(html, {
		status: init.status ?? 200,
		statusText: init.statusText,
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
		},
	});
}

function redirectResponse(location: string, status = 302): Response {
	if (!location.startsWith('/') || location.startsWith('//')) {
		throw new Error('Redirect location must be an internal path.');
	}

	return new Response(null, {
		status,
		headers: {
			Location: sanitizeInternalPath(location, '/'),
		},
	});
}

export { htmlResponse, redirectResponse };
