import type { BunFile } from 'bun';

/** Weak metadata validators avoid reading or hashing the file before Bun sends it. */
function staticFileResponse(request: Request, file: BunFile): Response {
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		return new Response(file);
	}

	const modified = file.lastModified;

	const etag = `W/"${file.size.toString(16)}-${modified.toString(16)}"`;

	const headers = new Headers({
		'content-type': file.type || 'application/octet-stream',
		'content-length': String(file.size),
		'last-modified': new Date(modified).toUTCString(),
		etag,
	});

	const condition = request.headers.get('if-none-match');

	let unchanged = false;

	// If-None-Match takes precedence even when its value is empty or does not match.
	if (condition !== null) {
		unchanged =
			condition.trim() === '*' ||
			condition
				.split(',')
				.some((candidate) => candidate.trim().replace(/^W\//, '') === etag.slice(2));
	} else {
		const since = Date.parse(request.headers.get('if-modified-since') ?? '');

		unchanged = Number.isFinite(since) && Math.floor(modified / 1000) * 1000 <= since;
	}

	if (unchanged) {
		headers.delete('content-length');

		return new Response(null, { status: 304, headers });
	}

	return new Response(request.method === 'HEAD' ? null : file, { headers });
}

export { staticFileResponse };
