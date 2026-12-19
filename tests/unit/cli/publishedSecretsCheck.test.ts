import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '@getstrata/cli';
import { EnvValidationError } from '@getstrata/core/config/envSchema';

import { secretsCheckCommand } from '../../../packages/strata-cli/src/commands/secretsCheck';
import { encryptionKeyring } from '../../helpers/encryptionKeyring';

import { captureConsole } from './helpers';

const sessionSecret = 'rotated-session-secret-with-enough-length';

const production = Object.freeze({
	APP_ENV: 'production',
	APP_URL: 'https://app.example.com',
	SESSION_SECRET: sessionSecret,
	AUTH_DEV_HEADERS: 'false',
	KMS_ENCRYPTION_KEYRING: encryptionKeyring('d'.repeat(64)),
	MAIL_DRIVER: 'smtp',
	CACHE_DRIVER: 'redis',
	QUEUE_DRIVER: 'redis',
	REDIS_URL: 'redis://cache.example:6379',
	TOKEN_HASH_PEPPER: 'token-pepper-0123456789abcdefghij',
	DATABASE_URL: 'postgresql://strata_app:rotated-app-secret@db.example/app',
});

describe('published secrets:check', () => {
	test('passes a production environment that the production boot accepts', async () => {
		const output = captureConsole();

		try {
			await secretsCheckCommand(production);
		} finally {
			output.restore();
		}

		expect(output.logs.at(-1)).toBe(
			'Production settings and secrets checks passed for this environment.',
		);
	});

	test('refuses to check an environment that is not production', async () => {
		for (const APP_ENV of ['local', 'development', 'test']) {
			await expect(secretsCheckCommand({ ...production, APP_ENV })).rejects.toThrow(
				'secrets:check applies the production rules. Run it with the deployment environment, for example APP_ENV=production bun strata secrets:check.',
			);
		}
	});

	test('applies the production secret rules without printing secret values', async () => {
		const placeholder = 'change-me-session-secret-placeholder-value';

		const failure = await secretsCheckCommand({ ...production, SESSION_SECRET: placeholder }).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).toContain('Production startup blocked');
		expect(String(failure)).not.toContain(placeholder);
	});

	test('applies the SCIM bearer token length at its 32-character limit', async () => {
		const scim = { ...production, FEATURE_SCIM: 'true' };

		await expect(
			secretsCheckCommand({ ...scim, SCIM_BEARER_TOKEN: 's'.repeat(31) }),
		).rejects.toThrow(
			/Production startup blocked: SCIM_BEARER_TOKEN must be at least 32 characters/,
		);

		const output = captureConsole();

		try {
			await secretsCheckCommand({ ...scim, SCIM_BEARER_TOKEN: 's'.repeat(32) });
		} finally {
			output.restore();
		}
	});

	test('refuses the published test API tokens', async () => {
		await expect(
			secretsCheckCommand({
				...production,
				ADMIN_API_TOKEN: 'strata-admin-test-token',
				MEMBER_API_TOKEN: 'rotated-member-token',
			}),
		).rejects.toThrow(
			/Production startup blocked: rotate ADMIN_API_TOKEN and MEMBER_API_TOKEN away from published test defaults/,
		);
	});

	test('validates framework settings before the secret rules', async () => {
		await expect(secretsCheckCommand({ ...production, PORT: 'eighty' })).rejects.toBeInstanceOf(
			EnvValidationError,
		);
	});

	test('is a registered command that reads the caller environment and takes no arguments', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-secrets-check-'));

		const output = captureConsole();

		const previous = process.env.APP_ENV;

		try {
			process.env.APP_ENV = 'local';
			expect(await runCli({ cwd: root, exitProcess: false, argv: ['secrets:check'] })).toBe(1);
			expect(output.errors.at(-1)).toContain('secrets:check applies the production rules');
			expect(
				await runCli({ cwd: root, exitProcess: false, argv: ['secrets:check', 'extra'] }),
			).toBe(1);
			expect(output.errors.at(-1)).toContain('secrets:check received too many arguments');
		} finally {
			if (previous === undefined) {
				delete process.env.APP_ENV;
			} else {
				process.env.APP_ENV = previous;
			}

			output.restore();
			await rm(root, { force: true, recursive: true });
		}
	});
});
