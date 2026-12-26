import { isAuthUserActive } from '#core/auth/accountState';
import type { AuthUser } from '#core/auth/authContext';
import {
	absentAuth,
	authenticatedAuth,
	type AuthOutcome,
	authUserFromOutcome,
	invalidAuth,
} from '#core/auth/authOutcome';
import type { AuthGuard } from '#core/auth/guardResolution';
import { authorizationScheme, readBearerToken } from '#core/http/statelessAuth';
import { timingSafeCompareString } from '#core/security/timingSafeCompare';

/** A guard for one static bearer token. */
export class ApiTokenGuard implements AuthGuard {
	readonly schemes = Object.freeze(['bearer']);

	constructor(
		private readonly options: {
			token: string;
			user: AuthUser;
		},
	) {}

	authenticate(request: Request): AuthOutcome {
		if (authorizationScheme(request) !== 'bearer') {
			return absentAuth;
		}

		const user = this.resolveUser(request);

		return user ? authenticatedAuth(user, 'bearer') : invalidAuth('bearer');
	}
	resolve(request: Request): AuthUser | null {
		return authUserFromOutcome(this.authenticate(request));
	}
	private resolveUser(request: Request): AuthUser | null {
		const token = readBearerToken(request);

		if (!token || !timingSafeCompareString(token, this.options.token)) {
			return null;
		}

		return isAuthUserActive(this.options.user) ? this.options.user : null;
	}
}
