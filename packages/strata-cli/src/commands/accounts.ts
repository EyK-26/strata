import type { AccountCommands } from '@getstrata/bootstrap/application';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { emailRule, required, stringRule, validateObject } from '@getstrata/core/validation/rules';

import { runInitialAdminCommand } from '../initialAdmin.ts';
import type { StrataAppConfig } from '../types.ts';

import { importApplication } from './migrate.ts';

function isAccountCommands(value: unknown): value is AccountCommands {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof Reflect.get(value, 'tenantRequired') === 'boolean' &&
		['function', 'undefined'].includes(typeof Reflect.get(value, 'createWorkspace')) &&
		['function', 'undefined'].includes(typeof Reflect.get(value, 'provisionInitialAdmin')) &&
		['function', 'undefined'].includes(typeof Reflect.get(value, 'resetMfa')) &&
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

	if (args.includes('--local-mfa') && isProductionEnv(environment)) {
		throw new Error('--local-mfa is available only in a local or test environment.');
	}

	const result = await runInitialAdminCommand(args, {
		tenantRequired,
		input,
		provision: (admin) => provisionInitialAdmin(admin, environment),
	});

	if (result) {
		console.log(
			'Local initial admin provisioned. Import this private URI into your authenticator:',
		);
		console.log(result.otpauth);
	} else {
		console.log(
			'Initial admin provisioned. Complete email verification and MFA through the application.',
		);
	}
}

async function createWorkspaceCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	const [slug] = args;

	if (args.length !== 1 || !slug) {
		throw new Error('Usage: bun strata workspace:create <slug>');
	}

	const { createWorkspace } = await applicationAccounts(app);

	if (!createWorkspace) {
		throw new Error('This application does not configure workspace accounts.');
	}

	const workspace = await createWorkspace(slug, Object.freeze({ ...process.env }));

	console.log(`Created workspace ${workspace.slug} (ID ${workspace.id}).`);
}

async function resetMfaCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	if (args.length !== 1) {
		throw new Error('Usage: bun strata auth:reset-mfa <account-email>');
	}

	const { email } = validateObject(
		{ email: args[0] },
		{ email: [required(), stringRule(), emailRule()] },
	);

	const { resetMfa } = await applicationAccounts(app);

	if (!resetMfa) {
		throw new Error('This application does not configure MFA recovery.');
	}

	await resetMfa(email, Object.freeze({ ...process.env }));
	console.log('MFA reset. The account must sign in and enroll a new factor.');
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

export { createWorkspaceCommand, encryptionRotateCommand, provisionAdminCommand, resetMfaCommand };
