interface OAuthProfile {
	providerUserId: string;
	/** Validated provider configuration under which this subject is stable. */
	providerScope?: string;
	email: string;
	name: string;
}

interface OAuthProvider {
	readonly name: string;
	exchangeCode(code: string, redirectUri?: string): Promise<OAuthProfile>;
}

export type { OAuthProfile, OAuthProvider };
