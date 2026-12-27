/** The sign-in of a generated application, as its README names it. */
type AuthStack = 'cookie' | 'token' | 'cookie-token';

/** The create-strata flags that give `auth`, for checks that loop over the three. */
function publicAuthFlags(auth: AuthStack): string[] {
	if (auth === 'token') {
		return ['--frontend=api'];
	}

	return auth === 'cookie-token' ? ['--frontend=react', '--api-tokens'] : ['--frontend=react'];
}

export type { AuthStack };
export { publicAuthFlags };
