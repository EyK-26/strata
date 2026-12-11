import type { BunRequest } from 'bun';

interface CookieReader {
	get(name: string): string | null | undefined;
}

/** Bun attaches a `CookieMap` to routed requests; plain `Request` objects have none. */
function isCookieReader(value: unknown): value is CookieReader {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		'get' in value &&
		typeof value.get === 'function'
	);
}

function readRequestCookie(request: Request, name: string): string | null {
	const cookies = 'cookies' in request ? request.cookies : undefined;

	if (isCookieReader(cookies)) {
		const value = cookies.get(name);

		if (value) {
			return value;
		}
	}

	const header = request.headers.get('cookie');

	if (!header) {
		return null;
	}

	for (const part of header.split(';')) {
		const idx = part.indexOf('=');

		if (idx === -1) {
			continue;
		}

		const cookieName = part.slice(0, idx).trim();

		if (cookieName !== name) {
			continue;
		}

		try {
			return decodeURIComponent(part.slice(idx + 1).trim());
		} catch {
			return null;
		}
	}

	return null;
}

function readBunRequestCookie(request: BunRequest, name: string): string | null {
	return request.cookies.get(name) ?? readRequestCookie(request, name);
}

export { readBunRequestCookie, readRequestCookie };
