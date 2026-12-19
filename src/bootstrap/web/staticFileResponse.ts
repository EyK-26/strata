import { realpath } from 'node:fs/promises';
import { sep } from 'node:path';

import { assertUrlPathUnderRoot } from '@getstrata/core/security/safePath';
import type { BunFile } from 'bun';

const rootAssets = ['/favicon.ico', '/robots.txt', '/manifest.webmanifest', '/sitemap.xml'];

function isPublicAsset(pathname: string): boolean {
	return pathname.startsWith('/assets/') || rootAssets.includes(pathname);
}

async function findPublicAsset(root: string, pathname: string): Promise<BunFile | undefined> {
	try {
		const decoded = decodeURIComponent(pathname);

		if (decoded.includes('\\') || decoded.split('/').some((segment) => segment.startsWith('.'))) {
			return undefined;
		}

		const [directory, path] = await Promise.all([
			realpath(root),
			realpath(assertUrlPathUnderRoot(root, pathname)),
		]);

		if (!path.startsWith(`${directory}${sep}`)) {
			return undefined;
		}

		if (
			path
				.slice(directory.length + 1)
				.split(sep)
				.some((part) => part.startsWith('.'))
		) {
			return undefined;
		}

		const file = Bun.file(path);

		return (await file.exists()) ? file : undefined;
	} catch {
		return undefined;
	}
}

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
		'cache-control': 'public, max-age=0, must-revalidate',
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

export { findPublicAsset, isPublicAsset, staticFileResponse };
