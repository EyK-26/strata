import { defineEnvSchema, resolveEnv } from '../config/envSchema';
import { browserCookieName, cookieHeader } from '../security/cookie';

/** The typed session variables the framework reads, with the defaults it applies. */
const sessionEnvSchema = defineEnvSchema({
	/** How long a signed-in browser session lasts, 14 days by default. */
	SESSION_TTL_SECONDS: {
		integer: true,
		minimum: 1,
		maximum: 2_147_483_647,
		default: String(60 * 60 * 24 * 14),
	},
});

/** Browser-visible cookie name shared by every session read, write and clear path. */
function sessionBrowserCookieName(cookieName: string, production: boolean): string {
	return browserCookieName(cookieName, production);
}

function sessionTtlSeconds(env: Readonly<Record<string, string | undefined>>): number {
	return resolveEnv(sessionEnvSchema, env).SESSION_TTL_SECONDS;
}

function clearSessionCookie(config: Readonly<{ cookieName: string; production: boolean }>): string {
	return cookieHeader(config.cookieName, '', { maxAge: 0, production: config.production });
}

export { clearSessionCookie, sessionBrowserCookieName, sessionEnvSchema, sessionTtlSeconds };
