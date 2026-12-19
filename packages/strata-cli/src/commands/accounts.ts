import type { AccountCommands } from '@getstrata/bootstrap/application';

import { runInitialAdminCommand } from '../initialAdmin.ts';
import type { StrataAppConfig } from '../types.ts';

import { importApplication } from './migrate.ts';

function isAccountCommands(value: unknown): value is AccountCommands {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof Reflect.get(value, 'tenantRequired') === 'boolean' &&
		['function', 'undefined'].includes(typeof Reflect.get(value, 'provisionInitialAdmin')) &&
		typeof Reflect.get(value, 'rotateEncryption') === 'function'
	);
}

/** The account commands `defineApp` returns when `auth.accounts` names the account directory. */
async function applicationAccounts(app: StrataAppConfig): Promise<AccountCommands> {
	const { path, module } = await importApplication(app);

	const commands: unknown = Reflect.get(module, 'accountCommands');

	if (!isAccountCommands(commands)) {
		throw new Error(
			`${path} must export accountCommands from defineApp; pass the account directory as auth.accounts.`,
		);
	}

	return commands;
}

async function provisionAdminCommand(
	app: StrataAppConfig,
	args: string[],
	input?: AsyncIterable<Uint8Array>,
): Promise<void> {
	const { tenantRequired, provisionInitialAdmin } = await applicationAccounts(app);

	// Refuse before reading any credential from stdin.
	if (!provisionInitialAdmin) {
		throw new Error(
			'This application does not provision an initial admin: it needs email verification, MFA and the initial_admin_provisioning migration, then auth.initialAdmin in defineApp.',
		);
	}

	const environment = Object.freeze({ ...process.env });

	await runInitialAdminCommand(args, {
		tenantRequired,
		input,
		provision: (admin) => provisionInitialAdmin(admin, environment),
	});
	console.log(
		'Initial admin provisioned. Complete email verification and MFA through the application.',
	);
}

async function encryptionRotateCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	if (args.length > 0) {
		throw new Error('Usage: bun strata encryption:rotate');
	}

	const changed = await (
		await applicationAccounts(app)
	).rotateEncryption(Object.freeze({ ...process.env }));

	console.log(
		changed === undefined
			? 'Nothing to rotate: no account field is encrypted.'
			: `Encryption rotation complete: ${changed} user(s) rewritten, audit passed.`,
	);
}

export { encryptionRotateCommand, provisionAdminCommand };
