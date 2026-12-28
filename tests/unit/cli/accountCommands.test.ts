import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { provisionAdmin } from '#cli/commands/accounts';
import { runCli } from '#cli/runCli';

import { commandInput } from '../../helpers/commandLine';
import { writeFakeApplication } from '../../helpers/fakeApplication';

import { captureConsole } from './helpers';

async function withinApplication(
	source: string,
	run: (root: string, application: string) => Promise<void>,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), 'strata-cli-account-'));

	try {
		await writeFile(join(root, 'app.ts'), source);
		await run(root, await writeFakeApplication(root, 'app.ts'));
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
	workspaceRequired: true,
	async createWorkspace(slug, environment, owner) {
		calls.push(['workspace', slug, Object.isFrozen(environment), ...(owner ? [owner] : [])]);
		return { id: 17, slug };
	},
	async resetMfa(email, environment) {
		calls.push(['reset', email, Object.isFrozen(environment)]);
	},
};
`,
		async (root, application) => {
			const output = captureConsole();

			try {
				const run = (...argv: string[]) => runCli(argv, { cwd: root });

				expect(await run('workspace:create')).toBe(1);
				expect(output.errors.at(-1)).toStartWith(
					'workspace:create requires <slug>.\nUsage: bun strata workspace:create <slug> [options]\n',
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
				expect(await run('workspace:create', 'south', '--owner', 'you@example.test')).toBe(0);
				expect(calls).toEqual([
					['workspace', 'north-shop', true],
					['reset', 'operator@example.test', true],
					['workspace', 'south', true, 'you@example.test'],
				]);
				expect(output.logs).toEqual([
					'Created workspace north-shop (ID 17).',
					'MFA reset. The account must sign in and enroll a new factor.',
					'Created workspace south (ID 17), owned by you@example.test.',
				]);
			} finally {
				output.restore();
			}
		},
	));

test('unavailable account operations refuse explicitly', () =>
	withinApplication(
		'export const accountCommands = { workspaceRequired: false };',
		async (root) => {
			const output = captureConsole();

			try {
				const run = (...argv: string[]) => runCli(argv, { cwd: root });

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
	workspaceRequired: true,
	async provisionInitialAdmin({ email, workspaceId, localMfa }, environment) {
		calls.push({ email, workspaceId, localMfa, appEnv: environment.APP_ENV, frozen: Object.isFrozen(environment) });
		return { otpauth: 'otpauth://totp/Fixture' };
	},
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
				'--workspace',
				'17',
				'--password-stdin',
				'--local-mfa',
			];

			try {
				const { calls } = await import(application);

				const provision = () =>
					provisionAdmin(
						{ root, application },
						commandInput('auth:provision-admin', args),
						input(),
					);

				process.env.APP_ENV = 'production';
				await expect(provision()).rejects.toThrow(
					'--local-mfa is available only in a local or test environment.',
				);
				expect(reads).toBe(0);
				expect(calls).toEqual([]);
				expect(output.logs).toEqual([]);

				process.env.APP_ENV = 'test';
				await provision();
				expect(reads).toBe(1);
				expect(calls).toEqual([
					{
						email: 'operator@example.test',
						workspaceId: 17,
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
