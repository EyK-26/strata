import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const IV_LENGTH = 12;

const TAG_LENGTH = 16;

function hashLookupValue(normalizedValue: string, key: Buffer): string {
	return createHmac('sha256', key).update(normalizedValue).digest('hex');
}

function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

/**
 * The keyring purposes of values outside declared model columns, whose purpose is `table.column`.
 * Whatever is encrypted under one is listed in core/database/encryptedStores for key rotation.
 */
const MFA_PURPOSE = 'mfa';

function webhookPurpose(workspaceId: unknown): string {
	return `webhook-${workspaceId ?? 'app'}`;
}

export { hashLookupValue, MFA_PURPOSE, normalizeEmail, webhookPurpose };

interface FieldEncryptionKeyringOptions {
	/** Public stable identifiers; never reuse an ID for different key material. */
	activeKeyId: string;
	encryptionKeys: Readonly<Record<string, Uint8Array>>;
	/** Separate lookup material, pinned independently of encryption-key rotation. */
	lookupKey: Uint8Array;
}

interface FieldEncryptionKeyring {
	readonly activeKeyId: string;
	encrypt(plaintext: string, purpose: string): string;
	decrypt(ciphertext: string, purpose: string): string;
	/** A keyed hash for one purpose. The input must already be normalized. */
	lookup(normalizedValue: string, purpose: string): string;
}

/** Authenticated encryption with purpose separation and independently pinned lookup material. */
function createFieldEncryptionKeyring(
	options: FieldEncryptionKeyringOptions,
): FieldEncryptionKeyring {
	const identifier = /^[A-Za-z0-9_-]{1,64}$/;

	// A purpose can be `table.column`.
	const purposeName = /^[A-Za-z0-9_.-]{1,128}$/;

	const copyKey = (value: Uint8Array): Buffer => {
		if (!(value instanceof Uint8Array) || value.byteLength !== 32) {
			throw new TypeError('Field encryption keys must be 32 bytes.');
		}

		return Buffer.from(value);
	};

	const entries = Object.entries(options.encryptionKeys);

	if (entries.length < 1 || entries.length > 32) {
		throw new TypeError('Field encryption keyrings require 1 to 32 keys.');
	}

	const keys = new Map<string, Buffer>();

	for (const [id, key] of entries) {
		if (!identifier.test(id)) {
			throw new TypeError('Invalid field encryption key identifier.');
		}

		keys.set(id, copyKey(key));
	}

	const activeKeyId = options.activeKeyId;

	const active = keys.get(activeKeyId);

	if (!active) {
		throw new TypeError('Active field encryption key is not retained.');
	}

	const lookup = copyKey(options.lookupKey);

	if ([...keys.values()].some((key) => key.equals(lookup))) {
		throw new TypeError('Lookup and encryption keys must be distinct.');
	}

	const associatedData = (id: string, purpose: string): Buffer => {
		if (!purposeName.test(purpose)) {
			throw new TypeError('Invalid field encryption purpose.');
		}

		return Buffer.from(`strata:field:v2:${id}:${purpose}`, 'utf8');
	};

	const decodePayload = (encoded: string): Buffer => {
		const payload = Buffer.from(encoded, 'base64');

		if (payload.length < IV_LENGTH + TAG_LENGTH || payload.toString('base64') !== encoded) {
			throw new Error('Invalid encrypted field.');
		}

		return payload;
	};

	return Object.freeze({
		activeKeyId,
		encrypt(plaintext: string, purpose: string): string {
			const aad = associatedData(activeKeyId, purpose);

			const iv = randomBytes(IV_LENGTH);

			const cipher = createCipheriv('aes-256-gcm', active, iv, { authTagLength: TAG_LENGTH });

			cipher.setAAD(aad);
			const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

			const payload = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64');

			return `enc:v2:${activeKeyId}:${payload}`;
		},
		decrypt(value: string, purpose: string): string {
			// Reject malformed purposes before attempting envelope authentication.
			associatedData(activeKeyId, purpose);
			try {
				const parts = value.split(':');

				if (parts.length !== 4 || parts[0] !== 'enc' || parts[1] !== 'v2') {
					throw new Error('Invalid envelope');
				}

				const id = parts[2] ?? '';

				const key = keys.get(id);

				if (!key) {
					throw new Error('Missing retained key');
				}

				const payload = decodePayload(parts[3] ?? '');

				const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, IV_LENGTH), {
					authTagLength: TAG_LENGTH,
				});

				decipher.setAAD(associatedData(id, purpose));
				decipher.setAuthTag(payload.subarray(payload.length - TAG_LENGTH));

				return Buffer.concat([
					decipher.update(payload.subarray(IV_LENGTH, payload.length - TAG_LENGTH)),
					decipher.final(),
				]).toString('utf8');
			} catch {
				// Neither ciphertext, key IDs, key material nor native exception details enter errors.
				throw new Error('Unable to decrypt encrypted field.');
			}
		},
		lookup(normalizedValue: string, purpose: string): string {
			if (!purposeName.test(purpose)) {
				throw new TypeError('Invalid field encryption purpose.');
			}

			return hashLookupValue(`${purpose}\0${normalizedValue}`, lookup);
		},
	});
}

export type { FieldEncryptionKeyring, FieldEncryptionKeyringOptions };
export { createFieldEncryptionKeyring };

interface ConfiguredFieldEncryption {
	readonly keyring: FieldEncryptionKeyring;
	readonly version: 2;
	encrypt(plaintext: string, purpose: string): string;
}

/** Stateless resolution keeps separately bundled auth entrypoints on the same configuration. */
function resolveFieldEncryptionKeyring(
	env: Readonly<Record<string, string | undefined>>,
): ConfiguredFieldEncryption | null {
	const raw = env.KMS_ENCRYPTION_KEYRING;

	if (raw === undefined) {
		return null;
	}

	try {
		if (!raw.trim() || raw.length > 16384) {
			throw new Error('Invalid configuration');
		}

		const parsed: unknown = JSON.parse(raw);

		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('Invalid configuration');
		}

		const config: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));

		if (
			Object.keys(config).some(
				(key) => !['version', 'activeKeyId', 'encryptionKeys', 'lookupKey'].includes(key),
			)
		) {
			throw new Error('Unknown option');
		}

		if (
			typeof config.activeKeyId !== 'string' ||
			config.version !== 2 ||
			!config.encryptionKeys ||
			typeof config.encryptionKeys !== 'object' ||
			Array.isArray(config.encryptionKeys)
		) {
			throw new Error('Invalid configuration');
		}

		const decodeKey = (value: unknown): Buffer => {
			if (typeof value !== 'string') {
				throw new Error('Invalid key');
			}

			if (/^[0-9a-f]{64}$/i.test(value)) {
				return Buffer.from(value, 'hex');
			}

			const decoded = Buffer.from(value, 'base64');

			if (decoded.length !== 32 || decoded.toString('base64') !== value) {
				throw new Error('Invalid key');
			}

			return decoded;
		};

		const keys = Object.fromEntries(
			Object.entries(config.encryptionKeys).map(([id, value]) => [id, decodeKey(value)]),
		);

		const lookup = decodeKey(config.lookupKey);

		const keyring = createFieldEncryptionKeyring({
			activeKeyId: config.activeKeyId,
			encryptionKeys: keys,
			lookupKey: lookup,
		});

		return Object.freeze({
			keyring,
			version: 2,
			encrypt(plaintext: string, purpose: string): string {
				return keyring.encrypt(plaintext, purpose);
			},
		});
	} catch {
		throw new Error('Invalid KMS_ENCRYPTION_KEYRING configuration.');
	}
}

export type { ConfiguredFieldEncryption };
export { resolveFieldEncryptionKeyring };
