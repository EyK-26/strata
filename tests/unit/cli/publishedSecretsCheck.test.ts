import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { secretsCheckCommand } from '#cli/commands/secretsCheck';
import * as loader from '#cli/loadApplication';
import { runCli } from '#cli/runCli';

import type { ComposedApplication } from '../../../src/bootstrap/application';

import { writeFakeApplication } from './fakeApplication';
import { captureConsole } from './helpers';

const production = Object.freeze({
	APP_ENV: 'production',
	MAIL_DRIVER: 'smtp',
});

describe('published secrets:check', () => {
	test("resolves the environment through the application's own check, with its defaults", async () => {
		const seen: Readonly<Record<string, string | undefined>>[] = [];

		const loaded = spyOn(loader, 'loadApplication').mockResolvedValue({
			checkEnvironment(environment: Readonly<Record<string, string | undefined>>) {
				seen.push(environment);

				if (environment.REFUSE) {
					throw new Error('Production startup blocked: refused by the application.');
				}
			},
			async checkModelKeys(environment: Readonly<Record<string, string | undefined>>) {
				if (environment.REFUSE_MODELS) {
					throw new Error('Set KMS_ENCRYPTION_KEYRING: refused by the application.');
				}
			},
		} as unknown as ComposedApplication);

		const application = { root: '/app', application: '/app/src/app.ts' };

		const output = captureConsole();

		const warn = spyOn(console, 'warn').mockImplementation(() => {});

		try {
			// The raw environment lacks MAIL_DRIVER=smtp, which only the application supplies:
			// the framework-only check would refuse it.
			const { MAIL_DRIVER: _mail, ...withoutMail } = production;

			await secretsCheckCommand(withoutMail, application);
			await expect(
				secretsCheckCommand({ ...withoutMail, REFUSE: '1' }, application),
			).rejects.toThrow('refused by the application');
			await expect(
				secretsCheckCommand({ ...withoutMail, REFUSE_MODELS: '1' }, application),
			).rejects.toThrow('KMS_ENCRYPTION_KEYRING');
			await secretsCheckCommand({ ...withoutMail, APP_ENV: 'local' }, application);
		} finally {
			loaded.mockRestore();
			warn.mockRestore();
			output.restore();
		}

		expect(seen).toHaveLength(4);
		expect(Object.isFrozen(seen[0])).toBe(true);
		expect(seen[0]?.MAIL_DRIVER).toBeUndefined();
		// A local environment passes without claiming that production rules were applied.
		expect(output.logs).toEqual([
			'Production settings and secrets checks passed for this environment.',
			'Settings checks passed. Use the deployment environment to apply production secrets rules.',
		]);
	});

	test('runs only inside an application and takes no arguments', async () => {
		const root = await mkdtemp(join(tmpdir(), 'strata-secrets-check-'));

		const output = captureConsole();

		try {
			expect(await runCli(['secrets:check'], { cwd: root })).toBe(1);
			expect(output.errors.at(-1)).toBe(
				'bun strata secrets:check runs inside an application: there is no src/app.ts here.',
			);
			await writeFakeApplication(root);
			expect(await runCli(['secrets:check', 'extra'], { cwd: root })).toBe(1);
			expect(output.errors.at(-1)).toContain('secrets:check received too many arguments');

			const checked: string[] = [];

			const loaded = spyOn(loader, 'loadApplication').mockResolvedValue({
				checkEnvironment() {
					checked.push('settings');
				},
				async checkModelKeys() {
					checked.push('models');
				},
			} as unknown as ComposedApplication);

			try {
				expect(await runCli(['secrets:check'], { cwd: root })).toBe(0);
				expect(checked).toEqual(['settings', 'models']);
			} finally {
				loaded.mockRestore();
			}
		} finally {
			output.restore();
			await rm(root, { force: true, recursive: true });
		}
	});
});
