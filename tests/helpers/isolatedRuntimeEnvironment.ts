import { encryptionKeyring } from './encryptionKeyring.ts';

// Capture the host login before any generated app replaces its process environment.
const runtimeDatabaseSource = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

/** Point the runtime and migration logins at the same disposable database. */
export function isolatedRuntimeEnvironment(databaseUrl: string) {
	if (!runtimeDatabaseSource) {
		throw new Error('Generated HTTP fixtures require a restricted runtime PostgreSQL URL.');
	}

	const runtime = new URL(runtimeDatabaseSource);

	runtime.pathname = new URL(databaseUrl).pathname;

	return {
		DATABASE_URL: runtime.href,
		APP_DATABASE_URL: runtime.href,
		MIGRATION_DATABASE_URL: databaseUrl,
		// What the generated .env sets: MFA needs a keyring, and field encryption stays off.
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		SIGNED_URL_SECRET: 'generated-fixture-signed-url-secret-32-characters',
	};
}
