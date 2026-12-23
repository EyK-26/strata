import {
	absentAuth,
	authenticatedAuth,
	authenticateProof,
	AuthenticationRequiredError,
	type AuthOutcome,
	authUserFromOutcome,
	invalidAuth,
	validatedAuthOutcome,
} from '@getstrata/core/auth/authOutcome';

import type { AuthBearerResolver } from '../contracts/authUserDirectory';
import { authorizationScheme, readBearerToken } from '../http/statelessAuth';
import { timingSafeCompareString } from '../security/timingSafeCompare';

import { isAuthUserActive } from './accountState';
import type { AuthUser, CredentialSource } from './authContext';
import { currentAuthUser, currentCredentialSource, isTokenCredential } from './authContext';
import {
	authenticateGuard,
	authenticateGuards,
	type AuthGuard,
	type CompositeDelegate,
	registerAuthGuard,
	type RegisteredAuthGuard,
	registerGuardDelegate,
} from './guardResolution';
import { requireAuthCapability } from './requireAuthCapability';
import {
	catalogAbilities,
	type RoleAbilityResolver,
	scopeTokenAbilities,
} from './tokenAbilityScope';

class GuestGuard implements AuthGuard {
	readonly schemes = Object.freeze(['']);

	constructor(
		private readonly options: {
			production: boolean;
			allowDevHeaders: boolean;
			abilities: { admin: readonly string[]; member: readonly string[] };
		},
	) {}
	/** Dev headers are read only here, behind the production and opt-in gate. */
	authenticate(request: Request): AuthOutcome {
		if (
			this.options.production ||
			!this.options.allowDevHeaders ||
			!request.headers.has('x-authenticated-user-id')
		) {
			return absentAuth;
		}

		const userId = request.headers.get('x-authenticated-user-id');

		if (!userId) {
			return invalidAuth('guest');
		}

		const role = request.headers.get('x-authenticated-user-role');

		const verified = request.headers.get('x-authenticated-email-verified');

		return authenticatedAuth(
			{
				id: userId,
				// A development principal has no account row: it is active at the first epoch.
				isActive: true,
				authVersion: 0,
				abilities: catalogAbilities(role, this.options.abilities),
				...(role ? { role } : {}),
				emailVerifiedAt: verified === 'true' ? new Date(0) : null,
			},
			'guest',
		);
	}
	resolve(request: Request): AuthUser | null {
		return authUserFromOutcome(this.authenticate(request));
	}
}

class ApiTokenGuard implements AuthGuard {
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

/** Opaque API tokens may have their own HTTP scheme. Basic is reserved for its own guard. */
function apiTokenScheme(value: unknown = 'Bearer'): string {
	if (
		typeof value !== 'string' ||
		!/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/.test(value) ||
		value.toLowerCase() === 'basic'
	) {
		throw new TypeError('The API token scheme must be an HTTP scheme token other than Basic.');
	}

	return value.toLowerCase();
}

class DatabaseTokenGuard implements AuthGuard {
	readonly schemes: readonly string[];
	private readonly scheme: string;

	constructor(
		private readonly tokens: AuthBearerResolver,
		scheme?: string,
	) {
		requireAuthCapability<AuthBearerResolver>(tokens, ['resolveUserFromToken'], 'API token');
		this.scheme = apiTokenScheme(scheme);
		this.schemes = Object.freeze([this.scheme]);
	}

	authenticate(request: Request): Promise<AuthOutcome> {
		const token = readBearerToken(request, this.scheme);

		return authenticateProof(
			'bearer',
			authorizationScheme(request) === this.scheme &&
				(this.scheme !== 'bearer' || token?.split('.').length !== 3),
			() => this.resolveUser(token),
		);
	}
	async resolve(request: Request): Promise<AuthUser | null> {
		return authUserFromOutcome(await this.authenticate(request));
	}
	private async resolveUser(token: string | null): Promise<AuthUser | null> {
		if (!token) {
			return null;
		}

		const user = await this.tokens.resolveUserFromToken(token);

		return user && isAuthUserActive(user) ? user : null;
	}
}

class CompositeGuard implements AuthGuard {
	readonly schemes: readonly string[];
	private readonly guards: readonly RegisteredAuthGuard[];

	constructor(guards: readonly AuthGuard[]) {
		this.guards = guards.map(registerAuthGuard);
		this.schemes = Object.freeze([...new Set(this.guards.flatMap((guard) => guard.schemes))]);
		registerGuardDelegate(this, CompositeGuard.prototype.authenticate, (request, attempt) =>
			authenticateGuards(this.guards, request, authorizationScheme(request), attempt),
		);
	}

	authenticate(request: Request): Promise<AuthOutcome> {
		return authenticateGuards(this.guards, request, authorizationScheme(request));
	}

	async resolve(request: Request): Promise<AuthUser | null> {
		return authUserFromOutcome(await this.authenticate(request));
	}
}

interface AuthManagerOptions {
	/** Optional pre-selection ceiling for stored token scopes in workspace applications. */
	credentialCeiling?: () => readonly string[];
	/** Current trusted role grants, captured once. Missing roles are passed as an empty string. */
	roleAbilities?: RoleAbilityResolver;
}

class AuthManager {
	private basicResolutions = new WeakMap<
		Request,
		{ authorization: string | null; mfaCode: string | null; result: Promise<AuthOutcome> }
	>();
	private readonly namedGuards = new Map<string, RegisteredAuthGuard>();
	private dispatchGuards: readonly RegisteredAuthGuard[];
	private readonly scopedGuards = new WeakMap<AuthGuard, AuthGuard>();
	private readonly roleAbilities: RoleAbilityResolver | undefined;
	private readonly credentialCeiling?: () => readonly string[];
	constructor(guard: AuthGuard, options: AuthManagerOptions = {}) {
		const registered = registerAuthGuard(guard);

		if (options.roleAbilities !== undefined && typeof options.roleAbilities !== 'function') {
			throw new TypeError('Role abilities must be resolved by a function.');
		}

		this.roleAbilities = options.roleAbilities;
		this.credentialCeiling = options.credentialCeiling;

		this.namedGuards.set('default', registered);
		this.dispatchGuards = [registered];
	}
	registerGuard(name: string, next: AuthGuard): this {
		const trimmed = name.trim();

		if (!trimmed) {
			throw new Error('Auth guard name must not be empty.');
		}

		this.namedGuards.set(trimmed, registerAuthGuard(next));
		const registered = [...this.namedGuards.values()];

		// Explicit registrations retain insertion order; the constructor guard is the fallback.
		this.dispatchGuards = [...registered.slice(1), ...registered.slice(0, 1)];
		this.basicResolutions = new WeakMap();

		return this;
	}
	use(name = 'default'): AuthGuard {
		const registered = this.namedGuards.get(name);

		if (!registered) {
			throw new Error(`Unknown auth guard "${name}".`);
		}

		const found = registered.guard;

		if (!this.roleAbilities) {
			return found;
		}

		let scoped = this.scopedGuards.get(found);

		if (!scoped) {
			const resolve: CompositeDelegate = async (request, attempt) =>
				this.withRoleAbilities(await authenticateGuard(found, request, attempt));

			scoped = {
				schemes: registered.schemes,
				authenticate: (request) => resolve(request),
			};
			registerGuardDelegate(scoped, scoped.authenticate, resolve);
			this.scopedGuards.set(found, scoped);
		}

		return scoped;
	}
	guardNames(): string[] {
		return [...this.namedGuards.keys()];
	}
	async authenticate(request?: Request): Promise<AuthOutcome> {
		return this.withRoleAbilities(await this.authenticateIdentity(request));
	}
	private withRoleAbilities(outcome: AuthOutcome): AuthOutcome {
		const roleAbilities = this.roleAbilities;

		if (!roleAbilities || outcome.status !== 'authenticated') {
			return outcome;
		}

		try {
			const { user, credentialSource } = outcome;

			if (user.role !== undefined && typeof user.role !== 'string') {
				throw new TypeError('Invalid principal role.');
			}

			const granted =
				user.tokenId !== undefined && this.credentialCeiling
					? this.credentialCeiling()
					: roleAbilities(user.role ?? '');

			if (
				!Array.isArray(granted) ||
				granted.some((ability) => typeof ability !== 'string' || !ability)
			) {
				throw new TypeError('Invalid role abilities.');
			}

			const scoped = isTokenCredential(user, credentialSource);

			const claimed =
				user.abilities === undefined && user.tokenId !== undefined ? [] : user.abilities;

			if (
				scoped &&
				claimed !== undefined &&
				(!Array.isArray(claimed) ||
					claimed.some((ability) => typeof ability !== 'string' || !ability))
			) {
				throw new TypeError('Invalid credential abilities.');
			}

			const abilities =
				scoped && claimed !== undefined ? scopeTokenAbilities(claimed, granted) : [...granted];

			return authenticatedAuth(
				{ ...user, id: user.id, abilities: Object.freeze(abilities) },
				credentialSource,
			);
		} catch (error) {
			return { status: 'error', user: null, credentialSource: outcome.credentialSource, error };
		}
	}
	private async authenticateIdentity(request?: Request): Promise<AuthOutcome> {
		if (!request) {
			const user = currentAuthUser();

			return user ? authenticatedAuth(user, currentCredentialSource()) : absentAuth;
		}

		if (authorizationScheme(request) !== 'basic') {
			this.basicResolutions.delete(request);

			return this.authenticateRequest(request);
		}

		const authorization = request.headers.get('authorization'),
			mfaCode = request.headers.get('x-mfa-code');

		const cached = this.basicResolutions.get(request);

		if (cached && cached.authorization === authorization && cached.mfaCode === mfaCode) {
			return cached.result;
		}

		const entry = { authorization, mfaCode, result: this.authenticateRequest(request) };

		this.basicResolutions.set(request, entry);
		const outcome = await entry.result;

		if (outcome.status === 'error' && this.basicResolutions.get(request) === entry) {
			this.basicResolutions.delete(request);
		}

		return outcome;
	}
	/** User-only convenience; composition must consume authenticate(). */
	async resolve(request?: Request): Promise<AuthUser | null> {
		return authUserFromOutcome(await this.authenticate(request));
	}
	async resolveWithSource(
		request?: Request,
	): Promise<{ user: AuthUser | null; credentialSource: CredentialSource }> {
		const outcome = await this.authenticate(request);

		const user = authUserFromOutcome(outcome);

		return { user, credentialSource: user ? outcome.credentialSource : null };
	}
	user(request?: Request): Promise<AuthUser | null> {
		return this.resolve(request);
	}
	async check(request?: Request): Promise<boolean> {
		return (await this.resolve(request)) !== null;
	}
	async requireUser(request?: Request): Promise<AuthUser> {
		const user = await this.resolve(request);

		if (!user) {
			throw new AuthenticationRequiredError();
		}

		return user;
	}
	private async authenticateRequest(request: Request): Promise<AuthOutcome> {
		const scheme = authorizationScheme(request);

		const outcome = await authenticateGuards(this.dispatchGuards, request, scheme);

		if (outcome.status !== 'absent' || !request.headers.has('authorization')) {
			return outcome;
		}

		return invalidAuth(scheme === 'bearer' || scheme === 'basic' ? scheme : null);
	}
}

export type { AuthGuard, AuthManagerOptions, AuthOutcome, AuthUser };
export {
	ApiTokenGuard,
	apiTokenScheme,
	AuthManager,
	absentAuth,
	authenticatedAuth,
	authenticateProof,
	authUserFromOutcome,
	CompositeGuard,
	DatabaseTokenGuard,
	GuestGuard,
	invalidAuth,
	requireAuthCapability,
	validatedAuthOutcome,
};
