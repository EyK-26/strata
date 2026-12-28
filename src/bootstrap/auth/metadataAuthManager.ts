import { BasicAuthGuard } from '#core/auth/basicAuthGuard';
import {
	type AuthGuard,
	AuthManager,
	CompositeGuard,
	DatabaseTokenGuard,
	GuestGuard,
} from '#core/auth/guard';
import type { WithAccountRow } from '#core/auth/passwordLogin';
import type { AuthUserDirectory } from '#core/contracts/authUserDirectory';
import type { MfaSecretCodec } from '#core/crypto/mfaSecret';
import type { CredentialAdmission } from '#core/http/throttleMiddleware';
import type { AuthEvents } from '#core/security/securityEvents';

export interface MetadataAuthOptions {
	readonly apiTokens: boolean;
	readonly basic: boolean;
	/** With the session guard. */
	readonly sessionGuard?: AuthGuard;
	readonly production: boolean;
	readonly allowDevHeaders: boolean;
	readonly mfaSecrets: MfaSecretCodec;
	readonly tokenPepper?: string;
	readonly apiTokenScheme?: string;
	readonly credentialAdmission?: CredentialAdmission;
	readonly authEvents?: AuthEvents;
	readonly abilities: { readonly admin: readonly string[]; readonly member: readonly string[] };
	/** Scoped credentials are narrowed again after workspace selection. */
	readonly credentialCeiling?: () => string[];
	readonly roleAbilities: (role: string) => string[];
}

/** Construct once for each metadata invocation, with invocation-bound narrow ports. */
export function createMetadataAuthManager(
	directory: AuthUserDirectory,
	options: MetadataAuthOptions,
	withAccount: WithAccountRow,
): AuthManager {
	const guards: AuthGuard[] = [];

	if (options.apiTokens) {
		guards.push(new DatabaseTokenGuard(directory, options.apiTokenScheme));
	}

	if (options.basic) {
		guards.push(
			new BasicAuthGuard({
				emailLookup: directory,
				withAccount,
				mfaSecrets: options.mfaSecrets,
				tokenPepper: options.tokenPepper,
				credentialAdmission: options.credentialAdmission,
				authEvents: options.authEvents,
			}),
		);
	}

	if (options.sessionGuard) {
		guards.push(options.sessionGuard);
	}

	if (!options.production && options.allowDevHeaders) {
		guards.push(new GuestGuard({ ...options, abilities: options.abilities }));
	}

	return new AuthManager(new CompositeGuard(guards), {
		roleAbilities: options.roleAbilities,
		credentialCeiling: options.credentialCeiling,
	});
}
