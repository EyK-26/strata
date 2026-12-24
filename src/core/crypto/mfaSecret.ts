import { resolveFieldEncryptionKeyring } from './fieldEncryption';

interface MfaSecretCodec {
	protectMfaSecret(secret: string): string;
	revealMfaSecret(secret: string | null | undefined): string | null;
}

/**
 * Capture owner-local key material; MFA never stores or accepts plaintext secrets. It needs
 * `KMS_ENCRYPTION_KEYRING` unless the application turns MFA off (`required: false`).
 */
function createMfaSecretCodec(
	env: Readonly<Record<string, string | undefined>>,
	{ required = true }: { readonly required?: boolean } = {},
): MfaSecretCodec {
	const configured = resolveFieldEncryptionKeyring(env);

	if (required && !configured) {
		throw new Error('MFA secrets require KMS_ENCRYPTION_KEYRING.');
	}

	return Object.freeze({
		protectMfaSecret(secret: string): string {
			if (!configured) {
				throw new Error('MFA secrets require KMS_ENCRYPTION_KEYRING.');
			}

			return configured.encrypt(secret, 'mfa');
		},
		revealMfaSecret(secret: string | null | undefined): string | null {
			if (!secret) {
				return null;
			}

			if (!secret.startsWith('enc:')) {
				throw new Error('MFA secrets must be encrypted.');
			}

			if (!configured) {
				throw new Error('MFA secrets require KMS_ENCRYPTION_KEYRING.');
			}

			return configured.keyring.decrypt(secret, 'mfa');
		},
	});
}

function protectMfaSecret(secret: string, codec: MfaSecretCodec): string {
	return codec.protectMfaSecret(secret);
}

function revealMfaSecret(secret: string | null | undefined, codec: MfaSecretCodec): string | null {
	return codec.revealMfaSecret(secret);
}

export type { MfaSecretCodec };
export { createMfaSecretCodec, protectMfaSecret, revealMfaSecret };
