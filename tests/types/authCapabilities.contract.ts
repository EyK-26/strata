/** Compiled contracts; not executed. */

import { defineAuth } from '#bootstrap/auth/accounts';
import { BasicAuthGuard } from '#core/auth/basicAuthGuard';
import { DatabaseTokenGuard } from '#core/auth/guard';
import type { WithAccountRow } from '#core/auth/passwordLogin';
import type {
	AuthAccountLookup,
	AuthBearerResolver,
	AuthEmailLookup,
} from '#core/contracts/authUserDirectory';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';

export function authCapabilityContracts(
	accounts: AuthAccountLookup,
	tokens: AuthBearerResolver,
	emailLookup: AuthEmailLookup,
	withAccount: WithAccountRow,
) {
	const mfaSecrets = createMfaSecretCodec(process.env);

	new DatabaseTokenGuard(tokens);
	new BasicAuthGuard({ mfaSecrets, emailLookup, withAccount });
	// @ts-expect-error An account lookup is not a bearer resolver.
	new DatabaseTokenGuard(accounts);
	// @ts-expect-error Basic looks an account up by its email.
	new BasicAuthGuard({ mfaSecrets, withAccount });
	// @ts-expect-error Basic stores the one-time code it accepts.
	new BasicAuthGuard({ mfaSecrets, emailLookup });
}

// @ts-expect-error A misspelled capability switches nothing, so it does not compile.
defineAuth({ passkey: true });
// @ts-expect-error The same beside known settings.
defineAuth({ guards: ['session'], passkeys: true, registraton: true });
