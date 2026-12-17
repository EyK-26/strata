import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { secretsCheckCommand } from '../../../src/cli/commands/secretsCheck';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

const envKeys = [
	'APP_ENV',
	'APP_URL',
	'SESSION_SECRET',
	'AUTH_DEV_HEADERS',
	'ADMIN_API_TOKEN',
	'MEMBER_API_TOKEN',
	'FEATURE_SCIM',
	'SCIM_BEARER_TOKEN',
	'SCIM_TENANT_TOKENS',
	'KMS_ENCRYPTION_KEY',
	'KMS_ENCRYPTION_KEYRING',
	'STRIPE_WEBHOOK_SECRET',
	'CORS_ALLOWED_ORIGINS',
	'FEATURE_PUBLIC_READS',
	'OAUTH_STATE_SECRET',
	'TOKEN_HASH_PEPPER',
	'MAIL_DRIVER',
	'CACHE_DRIVER',
	'QUEUE_DRIVER',
	'API_TOKEN_DEFAULT_EXPIRY_DAYS',
	'DATABASE_URL',
	'APP_DATABASE_URL',
	'TENANCY_DRIVER',
] as const;

const scimBearerToken = 's'.repeat(32);

const previousEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	for (const key of envKeys) {
		previousEnv[key] = process.env[key];
	}
});

afterEach(() => {
	for (const key of envKeys) {
		if (previousEnv[key] === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = previousEnv[key];
		}
	}
});

describe('secretsCheckCommand', () => {
	beforeEach(() => {
		process.env.APP_ENV = 'production';
		process.env.APP_URL = 'https://app.example.com';
		process.env.SESSION_SECRET = 'rotated-session-secret-with-enough-length';
		process.env.AUTH_DEV_HEADERS = 'false';
		process.env.ADMIN_API_TOKEN = 'rotated-admin-token';
		process.env.MEMBER_API_TOKEN = 'rotated-member-token';
		process.env.FEATURE_SCIM = 'true';
		process.env.SCIM_BEARER_TOKEN = scimBearerToken;
		delete process.env.SCIM_TENANT_TOKENS;
		process.env.KMS_ENCRYPTION_KEYRING = encryptionKeyring('d'.repeat(64));
		process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
		process.env.CORS_ALLOWED_ORIGINS = 'https://app.example.com';
		process.env.FEATURE_PUBLIC_READS = 'false';
		process.env.OAUTH_STATE_SECRET = 'oauth-state-secret-0123456789abcdef';
		process.env.MAIL_DRIVER = 'smtp';
		process.env.CACHE_DRIVER = 'redis';
		process.env.QUEUE_DRIVER = 'redis';
		process.env.TOKEN_HASH_PEPPER = 'token-pepper-0123456789abcdefghij';
		process.env.API_TOKEN_DEFAULT_EXPIRY_DAYS = '90';
		process.env.TENANCY_DRIVER = 'rls';
		process.env.DATABASE_URL = 'postgresql://strata_app:rotated-app-secret@db.example/app';
		delete process.env.APP_DATABASE_URL;
	});

	test('passes when production secrets are configured with a 32-character SCIM bearer token', () => {
		expect(() => secretsCheckCommand()).not.toThrow();
	});

	test('rejects a 31-character SCIM bearer token when SCIM is enabled', () => {
		process.env.SCIM_BEARER_TOKEN = scimBearerToken.slice(0, -1);

		expect(() => secretsCheckCommand()).toThrow(
			/Production startup blocked: SCIM_BEARER_TOKEN must be at least 32 characters/,
		);
	});

	test('throws when production defaults remain', () => {
		process.env.ADMIN_API_TOKEN = 'strata-admin-test-token';

		expect(() => secretsCheckCommand()).toThrow(
			/Production startup blocked: rotate ADMIN_API_TOKEN and MEMBER_API_TOKEN away from published test defaults/,
		);
	});
});
