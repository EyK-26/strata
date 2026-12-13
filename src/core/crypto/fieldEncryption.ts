import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const IV_LENGTH = 12;

const TAG_LENGTH = 16;

interface FieldEncryptionCodec {
	isFieldEncryptionEnabled(): boolean;
	protectEmail(email: string): { storedEmail: string; emailLookup: string };
	revealEmail(storedEmail: string): string;
	emailLookupForQuery(email: string): string;
}

/** Resolve and copy key material at owner construction, never during a request. */
function createFieldEncryptionCodec(
	env: Readonly<Record<string, string | undefined>>,
): FieldEncryptionCodec {
	const configured = resolveFieldEncryptionKeyring(env);

	const enabled =
		env.FEATURE_FIELD_ENCRYPTION === 'false'
			? false
			: env.FEATURE_FIELD_ENCRYPTION === 'true'
				? true
				: Boolean(configured);

	if (enabled && !configured) {
		throw new Error('Field encryption requires KMS_ENCRYPTION_KEYRING.');
	}

	return Object.freeze({
		isFieldEncryptionEnabled: () => enabled,
		protectEmail(email: string) {
			const normalized = normalizeEmail(email);

			if (configured && enabled) {
				return {
					storedEmail: configured.encrypt(normalized, 'email'),
					emailLookup: configured.keyring.lookup(normalized),
				};
			}

			return { storedEmail: normalized, emailLookup: normalized };
		},
		revealEmail(storedEmail: string) {
			if (configured && storedEmail.startsWith('enc:')) {
				return configured.keyring.decrypt(storedEmail, 'email');
			}

			if (storedEmail.startsWith('enc:')) {
				throw new Error('Encrypted fields require KMS_ENCRYPTION_KEYRING.');
			}

			return storedEmail;
		},
		emailLookupForQuery(email: string) {
			const normalized = normalizeEmail(email);

			if (configured && enabled) {
				return configured.keyring.lookup(normalized);
			}

			return normalized;
		},
	});
}

function isFieldEncryptionEnabled(codec: FieldEncryptionCodec): boolean {
	return codec.isFieldEncryptionEnabled();
}

function hashLookupValue(normalizedValue: string, key: Buffer): string {
	return createHmac('sha256', key).update(normalizedValue).digest('hex');
}

function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

function protectEmail(email: string, codec: FieldEncryptionCodec) {
	return codec.protectEmail(email);
}

function revealEmail(storedEmail: string, codec: FieldEncryptionCodec) {
	return codec.revealEmail(storedEmail);
}

function emailLookupForQuery(email: string, codec: FieldEncryptionCodec) {
	return codec.emailLookupForQuery(email);
}

export type { FieldEncryptionCodec };
export {
	createFieldEncryptionCodec,
	emailLookupForQuery,
	hashLookupValue,
	isFieldEncryptionEnabled,
	normalizeEmail,
	protectEmail,
	revealEmail,
};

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
	/** Input must already be normalized using the application's existing lookup contract. */
	lookup(normalizedValue: string): string;
}

/** Authenticated encryption with purpose separation and independently pinned lookup material. */
function createFieldEncryptionKeyring(
	options: FieldEncryptionKeyringOptions,
): FieldEncryptionKeyring {
	const identifier = /^[A-Za-z0-9_-]{1,64}$/;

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
		if (!identifier.test(purpose)) {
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
		lookup(normalizedValue: string): string {
			return hashLookupValue(normalizedValue, lookup);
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

	if (raw === undefined && !env.KMS_ENCRYPTION_KEY?.trim()) {
		return null;
	}

	try {
		if (!raw || !raw.trim() || raw.length > 16384 || env.KMS_ENCRYPTION_KEY?.trim()) {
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
