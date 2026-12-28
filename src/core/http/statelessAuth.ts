function authorizationScheme(request: Request): string {
	const header = request.headers.get('authorization')?.trim() ?? '';

	const scheme = header.split(/\s+/, 1)[0];

	return scheme ? scheme.toLowerCase() : '';
}

function readBearerToken(request: Request, scheme = 'bearer'): string | null {
	const header = request.headers.get('authorization')?.trim() ?? '';

	const prefix = `${scheme.toLowerCase()} `;

	if (!header.toLowerCase().startsWith(prefix)) {
		return null;
	}

	const token = header.slice(prefix.length).trim();

	return token.length > 0 ? token : null;
}

function readBasicCredentials(request: Request): { username: string; password: string } | null {
	const header = request.headers.get('authorization')?.trim() ?? '';

	if (!header.toLowerCase().startsWith('basic ')) {
		return null;
	}

	// The header is trimmed and starts with "basic ", so the encoded part is never empty, and
	// base64 decoding of a string never throws (invalid characters are skipped).
	const decoded = Buffer.from(header.slice('Basic '.length).trim(), 'base64').toString('utf8');

	const separator = decoded.indexOf(':');

	const username = decoded.slice(0, Math.max(separator, 0));

	// A name that is empty or holds a control character is no account's address.
	if (!username.trim() || /\p{Cc}/u.test(username)) {
		return null;
	}

	return { username, password: decoded.slice(separator + 1) };
}

export { authorizationScheme, readBasicCredentials, readBearerToken };
