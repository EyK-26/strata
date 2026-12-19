import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
	MAIL_HOST: 'mail.example.com',
	MAIL_FROM: 'noreply@example.com',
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

	test('reports a successful local check without claiming production validation', async () => {
		const output = captureConsole();

		try {
			await secretsCheckCommand({ ...production, APP_ENV: 'local' });
			expect(output.logs.at(-1)).toContain(
				'Settings checks passed. Use the deployment environment',
			);
		} finally {
			output.restore();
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

	test('rejects invalid Redis URLs without printing credentials and refuses insecure SMTP', async () => {
		for (const REDIS_URL of [
			'http://user:fixture-password@cache.example:6379',
			'redis://user:fixture-password%ZZ@cache.example:6379',
		]) {
			const failure = await secretsCheckCommand({ ...production, REDIS_URL }).catch(
				(error: unknown) => error,
			);

			expect(failure).toBeInstanceOf(Error);
			expect(String(failure)).toContain('REDIS_URL must be a complete redis:// or rediss:// URL.');
			expect(String(failure)).not.toContain('fixture-password');
		}

		await expect(
			secretsCheckCommand({ ...production, MAIL_ALLOW_INSECURE_LOCAL: 'true' }),
		).rejects.toThrow('MAIL_ALLOW_INSECURE_LOCAL must be false');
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

	test("resolves the environment through the application's checkEnvironment, with its defaults", async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-secrets-check-app-'));

		const application = join(root, 'createApp.ts');

		const seen: Record<string, string | undefined>[] = [];

		const key = `secretsCheck${crypto.randomUUID().replaceAll('-', '')}`;

		Object.assign(globalThis, { [key]: seen });
		await writeFile(
			application,
			`export function checkEnvironment(environment) {
	globalThis.${key}.push(environment);
	if (environment.REFUSE) throw new Error("Production startup blocked: refused by the application.");
}
`,
		);

		const output = captureConsole();

		const warn = spyOn(console, 'warn').mockImplementation(() => {});

		try {
			// The raw environment lacks MAIL_DRIVER=smtp, which only the application's default
			// supplies: the framework-only check would refuse it.
			const { MAIL_DRIVER: _mail, ...withoutMail } = production;

			await secretsCheckCommand(withoutMail, application);
			await expect(
				secretsCheckCommand({ ...withoutMail, REFUSE: '1' }, application),
			).rejects.toThrow('refused by the application');
			await expect(secretsCheckCommand(withoutMail)).rejects.toThrow('MAIL_DRIVER');
		} finally {
			warn.mockRestore();
			output.restore();
			Reflect.deleteProperty(globalThis, key);
			await rm(root, { force: true, recursive: true });
		}

		expect(seen).toHaveLength(2);
		expect(Object.isFrozen(seen[0])).toBe(true);
		expect(seen[0]?.MAIL_DRIVER).toBeUndefined();
		expect(output.logs).toEqual([
			'Production settings and secrets checks passed for this environment.',
		]);
	});

	test('says when the application entry cannot apply its defaults, then checks the environment alone', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-secrets-check-old-app-'));

		const application = join(root, 'createApp.ts');

		await writeFile(application, 'export function bootstrapApp() {}\n');

		const output = captureConsole();

		const warnings: string[] = [];

		const warn = spyOn(console, 'warn').mockImplementation((message: unknown) => {
			warnings.push(String(message));
		});

		try {
			await secretsCheckCommand(production, application);
			await secretsCheckCommand(production);
		} finally {
			warn.mockRestore();
			output.restore();
			await rm(root, { force: true, recursive: true });
		}

		expect(warnings).toContain(
			`${application} does not export checkEnvironment from defineApp, so the application's defaults are not applied. Export it next to bootstrapApp.`,
		);
		expect(warnings).toContain(
			'No application entry in strata.config.ts, so only the environment is checked, without application defaults.',
		);
	});

	test('is a registered command that reads the caller environment and takes no arguments', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-secrets-check-'));

		const output = captureConsole();

		const previous = process.env.APP_ENV;

		const previousMfa = process.env.FEATURE_MFA;

		try {
			process.env.APP_ENV = 'local';
			process.env.FEATURE_MFA = 'false';
			expect(await runCli({ cwd: root, exitProcess: false, argv: ['secrets:check'] })).toBe(0);
			expect(output.logs.at(-1)).toContain('Settings checks passed.');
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

			if (previousMfa === undefined) {
				delete process.env.FEATURE_MFA;
			} else {
				process.env.FEATURE_MFA = previousMfa;
			}

			output.restore();
			await rm(root, { force: true, recursive: true });
		}
	});
});
