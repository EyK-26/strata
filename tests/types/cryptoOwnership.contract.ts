import { resolveFieldEncryptionKeyring } from '#core/crypto/fieldEncryption';
import { createMfaSecretCodec, revealMfaSecret } from '#core/crypto/mfaSecret';

function explicitCryptoOwnership() {
	const secrets = createMfaSecretCodec({ APP_ENV: 'test' });

	revealMfaSecret(null, secrets);
	// @ts-expect-error An owner must supply its configuration explicitly.
	createMfaSecretCodec();
	// @ts-expect-error Keyring resolution has no ambient default.
	resolveFieldEncryptionKeyring();
}

void explicitCryptoOwnership;
