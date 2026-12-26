/** Compiled contracts; not executed. */

import type { AuthReader } from '#core/auth/authReader';
import { BasicAuthGuard } from '#core/auth/basicAuthGuard';
import { DatabaseTokenGuard } from '#core/auth/guard';
import type {
	AuthAccountLookup,
	AuthBearerResolver,
	AuthCredentialVerifier,
	AuthEmailLookup,
} from '#core/contracts/authUserDirectory';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { createRequireAuthMiddleware } from '#core/http/requireAuthMiddleware';

export function authCapabilityContracts(
	accounts: AuthAccountLookup,
	tokens: AuthBearerResolver,
	emailLookup: AuthEmailLookup,
	credentials: AuthCredentialVerifier,
) {
	const persistRecovery = async () => false;

	new DatabaseTokenGuard(tokens);
	new BasicAuthGuard({
		mfaSecrets: createMfaSecretCodec(process.env),
		accounts,
		emailLookup,
		persistRecovery,
	});
	new BasicAuthGuard({
		mfaSecrets: createMfaSecretCodec(process.env),
		accounts,
		credentials,
		persistRecovery,
	});
	// @ts-expect-error An account lookup is not a bearer resolver.
	new DatabaseTokenGuard(accounts);
	// @ts-expect-error Basic requires at least one credential lookup capability.
	new BasicAuthGuard({ mfaSecrets: createMfaSecretCodec(process.env), accounts, persistRecovery });
}

/** Custom middleware adapters need only the capability their middleware consumes. */
export function middlewareCapabilityContracts(
	authenticator: Pick<AuthReader, 'authenticate'>,
	checker: Pick<AuthReader, 'check'>,
) {
	createRequireAuthMiddleware(checker);
	// @ts-expect-error Authentication outcomes do not replace the boolean check capability.
	createRequireAuthMiddleware(authenticator);
}

// @ts-expect-error A misspelled capability switches nothing, so it does not compile.
defineAuth({ passkey: true });
// @ts-expect-error The same beside known settings.
defineAuth({ guards: ['session'], passkeys: true, registraton: true });
