import { establishedAuthReader } from '@getstrata/core/auth/authReader';
import { BasicAuthGuard, type BasicAuthGuardOptions } from '@getstrata/core/auth/basicAuthGuard';
import {
	type AuthGuard,
	AuthManager,
	CompositeGuard,
	DatabaseTokenGuard,
	GuestGuard,
	requireAuthCapability,
} from '@getstrata/core/auth/guard';
import type { VerifyJwtOptions } from '@getstrata/core/auth/jwt';
import { JwtGuard } from '@getstrata/core/auth/jwtGuard';
import {
	persistAcceptedTotpStep,
	persistConsumedRecoveryHash,
} from '@getstrata/core/auth/passwordLogin';
import type { readSession } from '@getstrata/core/auth/sessionCookie';
import { SessionGuard } from '@getstrata/core/auth/sessionGuard';
import type {
	AuthAccountLookup,
	AuthBearerResolver,
	AuthCredentialVerifier,
	AuthEmailLookup,
	AuthSessionValidity,
	AuthUserDirectory,
	AuthUserRecord,
} from '@getstrata/core/contracts/authUserDirectory';
import type { SelectedSession } from '@getstrata/core/contracts/persistence';
import type { MfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import type { CredentialAdmission } from '@getstrata/core/http/throttleMiddleware';
import type { AuthEvents } from '@getstrata/core/security/securityEvents';

import { CORE_AUTH_TOKEN } from '../config';
import type { ServiceProvider } from '../contracts';

export interface MetadataAuthOptions {
	readonly mechanisms: readonly ('api' | 'jwt' | 'basic' | 'session')[];
	readonly sessionGuard?: AuthGuard;
	readonly production: boolean;
	readonly allowDevHeaders: boolean;
	readonly jwtSecret: string;
	readonly jwt?: VerifyJwtOptions;
	readonly mfaSecrets: MfaSecretCodec;
	readonly tokenPepper?: string;
	readonly credentialAdmission?: CredentialAdmission;
	readonly authEvents?: AuthEvents;
	readonly hasSessionCredential?: (request: Request) => boolean;
	readonly readSession: (request: Request) => ReturnType<typeof readSession>;
	readonly abilities: { readonly admin: readonly string[]; readonly member: readonly string[] };
	/** Scoped credentials are narrowed again after workspace selection. */
	readonly credentialCeiling?: () => string[];
	readonly roleAbilities: (role: string) => string[];
}

/** Construct once for each metadata invocation, with invocation-bound narrow ports. */
export function createMetadataAuthManager(
	directory: Partial<AuthUserDirectory>,
	options: MetadataAuthOptions,
	persistRecovery: (record: AuthUserRecord, hash: string) => Promise<boolean>,
	persistTotp?: (record: AuthUserRecord, step: number) => Promise<boolean>,
): AuthManager {
	const enabled = new Set(options.mechanisms);

	if ([...enabled].some((name) => !['api', 'jwt', 'basic', 'session'].includes(name))) {
		throw new TypeError('Unknown authentication mechanism.');
	}

	const named = new Map<string, AuthGuard>();

	const guards: AuthGuard[] = [];

	const add = (name: string, guard: AuthGuard) => {
		named.set(name, guard);
		guards.push(guard);

		return guard;
	};

	if (enabled.has('api')) {
		const api = add(
			'api',
			new DatabaseTokenGuard(
				requireAuthCapability<AuthBearerResolver>(directory, ['resolveUserFromToken'], 'API token'),
			),
		);

		named.set('access_token', api);
	}

	if (enabled.has('jwt')) {
		if (!options.jwtSecret) {
			throw new TypeError('Set JWT_SECRET (32+ characters) for JWT authentication.');
		}

		add(
			'jwt',
			new JwtGuard({
				directory: requireAuthCapability<AuthAccountLookup>(directory, ['findByIdOrThrow'], 'JWT'),
				...options.jwt,
				secret: options.jwtSecret,
				abilities: options.roleAbilities,
			}),
		);
	}

	if (enabled.has('basic')) {
		const accounts = requireAuthCapability<AuthAccountLookup>(
			directory,
			['findByIdOrThrow'],
			'Basic account',
		);

		const emailLookup =
			directory.findByEmail === undefined
				? undefined
				: requireAuthCapability<AuthEmailLookup>(directory, ['findByEmail'], 'Basic email lookup');

		const credentials =
			directory.verifyCredentials === undefined
				? undefined
				: requireAuthCapability<AuthCredentialVerifier>(
						directory,
						['verifyCredentials'],
						'Basic credentials',
					);

		let basic: BasicAuthGuardOptions;

		if (emailLookup) {
			basic = {
				accounts,
				emailLookup,
				credentials,
				persistRecovery,
				persistTotp,
				mfaSecrets: options.mfaSecrets,
				tokenPepper: options.tokenPepper,
			};
		} else if (credentials) {
			basic = {
				accounts,
				credentials,
				persistRecovery,
				persistTotp,
				mfaSecrets: options.mfaSecrets,
				tokenPepper: options.tokenPepper,
			};
		} else {
			throw new TypeError('Basic authentication requires an email lookup or credential verifier.');
		}

		add(
			'basic',
			new BasicAuthGuard({
				...basic,
				credentialAdmission: options.credentialAdmission,
				authEvents: options.authEvents,
			}),
		);
	}

	if (enabled.has('session')) {
		const session = add(
			'web',
			options.sessionGuard !== undefined
				? requireAuthCapability<AuthGuard>(options.sessionGuard, ['authenticate'], 'custom session')
				: new SessionGuard(
						requireAuthCapability<AuthAccountLookup>(
							directory,
							['findByIdOrThrow'],
							'session account',
						),
						{
							read: options.readSession,
							hasCredential: requireAuthCapability<
								Required<Pick<MetadataAuthOptions, 'hasSessionCredential'>>
							>(options, ['hasSessionCredential'], 'session presence').hasSessionCredential,
							abilities: options.roleAbilities,
							validity:
								directory.hasActiveBrowserSession === undefined
									? null
									: requireAuthCapability<AuthSessionValidity>(
											directory,
											['hasActiveBrowserSession'],
											'session validity',
										),
						},
					),
		);

		named.set('session', session);
	}

	if (!options.production && options.allowDevHeaders) {
		guards.push(new GuestGuard({ ...options, abilities: options.abilities }));
	}

	const auth = new AuthManager(new CompositeGuard(guards), {
		roleAbilities: options.roleAbilities,
		credentialCeiling: options.credentialCeiling,
	});

	for (const [name, guard] of named) {
		auth.registerGuard(name, guard);
	}

	return auth;
}

const authProvider: ServiceProvider = {
	name: 'core.auth',
	register({ container }) {
		container.set(CORE_AUTH_TOKEN, establishedAuthReader);
	},
};

export default authProvider;

/** Keep the application's identifier scope around both one-time proof writes. */
export function createPersistentAuthManager(
	directory: Partial<AuthUserDirectory>,
	options: MetadataAuthOptions,
	withAccount: (id: number, write: (database: SelectedSession) => Promise<void>) => Promise<void>,
) {
	return createMetadataAuthManager(
		directory,
		options,
		async (record, hash) => {
			await withAccount(record.id, (database) =>
				persistConsumedRecoveryHash(database, record.id, record.mfa_recovery_codes, hash),
			);

			return true;
		},
		async (record, step) => {
			await withAccount(record.id, (database) =>
				persistAcceptedTotpStep(database, record.id, record.mfa_secret, step),
			);

			return true;
		},
	);
}
