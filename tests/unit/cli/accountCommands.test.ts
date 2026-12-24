import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '@getstrata/cli';

import { provisionAdminCommand } from '../../../packages/strata-cli/src/commands/accounts';

import { captureConsole } from './helpers';

async function withinApplication(
	source: string,
	run: (root: string, application: string) => Promise<void>,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), 'strata-cli-account-'));

	try {
		const application = join(root, 'app.ts');

		await writeFile(join(root, 'strata.config.ts'), 'export default { application: "./app.ts" };');
		await writeFile(application, source);
		await run(root, application);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}

test('workspace creation and MFA recovery pass validated arguments to the application', () =>
	withinApplication(
		`
const calls = [];
export { calls };
export const accountCommands = {
	tenantRequired: true,
	async createWorkspace(slug, environment) {
		calls.push(['workspace', slug, Object.isFrozen(environment)]);
		return { id: 17, slug };
	},
	async resetMfa(email, environment) {
		calls.push(['reset', email, Object.isFrozen(environment)]);
	},
	async rotateEncryption() {},
};
`,
		async (root, application) => {
			const output = captureConsole();

			try {
				const run = (...argv: string[]) => runCli({ cwd: root, argv, exitProcess: false });

				expect(await run('workspace:create')).toBe(1);
				expect(output.errors.at(-1)).toStartWith(
					'workspace:create requires <slug>.\nUsage: bun strata workspace:create <slug>\n',
				);
				expect(await run('auth:reset-mfa')).toBe(1);
				expect(output.errors.at(-1)).toStartWith(
					'auth:reset-mfa requires <account-email>.\nUsage: bun strata auth:reset-mfa <account-email>\n',
				);
				expect(await run('auth:reset-mfa', 'operator@example.test', 'extra')).toBe(1);
				expect(output.errors.at(-1)).toStartWith('auth:reset-mfa received too many arguments.\n');
				expect(await run('auth:reset-mfa', 'invalid')).toBe(1);
				expect(output.errors.at(-1)).toBe('The given data was invalid.');

				const { calls } = await import(application);

				expect(calls).toEqual([]);
				expect(output.logs).toEqual([]);
				expect(await run('workspace:create', 'north-shop')).toBe(0);
				expect(await run('auth:reset-mfa', 'operator@example.test')).toBe(0);
				expect(calls).toEqual([
					['workspace', 'north-shop', true],
					['reset', 'operator@example.test', true],
				]);
				expect(output.logs).toEqual([
					'Created workspace north-shop (ID 17).',
					'MFA reset. The account must sign in and enroll a new factor.',
				]);
			} finally {
				output.restore();
			}
		},
	));

test('unavailable account operations refuse explicitly', () =>
	withinApplication(
		'export const accountCommands = { tenantRequired: false, async rotateEncryption() {} };',
		async (root) => {
			const output = captureConsole();

			try {
				const run = (...argv: string[]) => runCli({ cwd: root, argv, exitProcess: false });

				expect(await run('workspace:create', 'north-shop')).toBe(1);
				expect(output.errors.at(-1)).toBe(
					'This application does not configure workspace accounts.',
				);
				expect(await run('auth:reset-mfa', 'operator@example.test')).toBe(1);
				expect(output.errors.at(-1)).toBe('This application does not configure MFA recovery.');
				expect(output.logs).toEqual([]);
			} finally {
				output.restore();
			}
		},
	));

test('local MFA provisioning checks the environment before reading stdin', () =>
	withinApplication(
		`
const calls = [];
export { calls };
export const accountCommands = {
	tenantRequired: true,
	async provisionInitialAdmin({ email, tenantId, localMfa }, environment) {
		calls.push({ email, tenantId, localMfa, appEnv: environment.APP_ENV, frozen: Object.isFrozen(environment) });
		return { otpauth: 'otpauth://totp/Fixture' };
	},
	async rotateEncryption() {},
};
`,
		async (root, application) => {
			const previous = process.env.APP_ENV;

			const output = captureConsole();

			let reads = 0;

			async function* input() {
				reads++;
				yield new TextEncoder().encode('sample-only-fixture-password\n');
			}

			const args = [
				'--email',
				'operator@example.test',
				'--name',
				'Operator',
				'--tenant',
				'17',
				'--password-stdin',
				'--local-mfa',
			];

			try {
				const { calls } = await import(application);

				process.env.APP_ENV = 'production';
				await expect(provisionAdminCommand({ root, application }, args, input())).rejects.toThrow(
					'--local-mfa is available only in a local or test environment.',
				);
				expect(reads).toBe(0);
				expect(calls).toEqual([]);
				expect(output.logs).toEqual([]);

				process.env.APP_ENV = 'test';
				await provisionAdminCommand({ root, application }, args, input());
				expect(reads).toBe(1);
				expect(calls).toEqual([
					{
						email: 'operator@example.test',
						tenantId: 17,
						localMfa: true,
						appEnv: 'test',
						frozen: true,
					},
				]);
				expect(output.logs).toEqual([
					'Local initial admin provisioned. Import this private URI into your authenticator:',
					'otpauth://totp/Fixture',
				]);
			} finally {
				if (previous === undefined) {
					delete process.env.APP_ENV;
				} else {
					process.env.APP_ENV = previous;
				}

				output.restore();
			}
		},
	));
