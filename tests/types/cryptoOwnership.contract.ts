import {
	createFieldEncryptionCodec,
	resolveFieldEncryptionKeyring,
} from '#core/crypto/fieldEncryption';
import { createMfaSecretCodec, revealMfaSecret } from '#core/crypto/mfaSecret';

function explicitCryptoOwnership() {
	const fields = createFieldEncryptionCodec({ FEATURE_FIELD_ENCRYPTION: 'false' });

	const secrets = createMfaSecretCodec({ APP_ENV: 'test' });

	fields.protectEmail('user@example.test');
	revealMfaSecret(null, secrets);
	// @ts-expect-error An owner must supply its environment explicitly.
	createFieldEncryptionCodec();
	// @ts-expect-error An owner must supply its configuration explicitly.
	createMfaSecretCodec();
	// @ts-expect-error Keyring resolution has no ambient default.
	resolveFieldEncryptionKeyring();
}

void explicitCryptoOwnership;
