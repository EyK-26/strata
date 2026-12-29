function readRequestCookie(request: Request, name: string): string | null {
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

export { readRequestCookie };
