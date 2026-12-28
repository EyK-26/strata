/** Host cookies must use Secure, Path=/ and no Domain attribute on both set and clear. */
function browserCookieName(name: string, production: boolean): string {
	return production && !name.startsWith('__Host-') ? `__Host-${name}` : name;
}

/**
 * The `Set-Cookie` text of a cookie the framework keeps for the browser: `HttpOnly`, for every
 * path, `__Host-` and `Secure` in production. A browser takes `SameSite=None` only with `Secure`.
 */
function cookieHeader(
	name: string,
	value: string,
	options: {
		readonly maxAge: number;
		readonly production: boolean;
		readonly sameSite?: 'Lax' | 'None';
	},
): string {
	const { maxAge, production, sameSite = 'Lax' } = options;

	const secure = production || sameSite === 'None' ? '; Secure' : '';

	return `${browserCookieName(name, production)}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${secure}`;
}

export { browserCookieName, cookieHeader };
