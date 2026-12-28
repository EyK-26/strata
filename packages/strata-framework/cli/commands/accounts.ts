import type { AccountCommands } from '#bootstrap/application';
import { isProductionEnv } from '#core/runtime/appEnv';
import { rule, validateObject } from '#core/validation/rules';

import { runInitialAdminCommand } from '../initialAdmin.ts';
import { loadApplication } from '../loadApplication.ts';
import type { CommandInput, StrataAppConfig } from '../types.ts';

/** The account commands of the application's auth configuration. */
async function applicationAccounts(app: StrataAppConfig): Promise<AccountCommands> {
	const { accountCommands } = await loadApplication(app);

	if (!accountCommands) {
		throw new Error('This application has no accounts: defineApplication has no auth.');
	}

	return accountCommands;
}

async function provisionAdmin(
	app: StrataAppConfig,
	{ options, environment }: CommandInput,
	input?: AsyncIterable<Uint8Array>,
): Promise<void> {
	const { workspaceRequired, provisionInitialAdmin } = await applicationAccounts(app);

	// Refuse before reading any credential from stdin.
	if (!provisionInitialAdmin) {
		throw new Error(
			'This application does not provision an initial admin: it needs email verification, MFA and the initial_admin_provisioning migration.',
		);
	}

	const localMfa = options['local-mfa'] === true;

	if (localMfa && isProductionEnv(environment)) {
		throw new Error('--local-mfa is available only in a local or test environment.');
	}

	const result = await runInitialAdminCommand(
		{
			email: String(options.email),
			name: String(options.name),
			workspace: options.workspace === undefined ? undefined : String(options.workspace),
			localMfa,
		},
		{
			workspaceRequired,
			input,
			provision: (admin) => provisionInitialAdmin(admin, environment),
		},
	);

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

async function createWorkspace(
	app: StrataAppConfig,
	{ args, options, environment }: CommandInput,
): Promise<void> {
	const accounts = await applicationAccounts(app);

	if (!accounts.createWorkspace) {
		throw new Error('This application does not configure workspace accounts.');
	}

	const owner = options.owner === undefined ? undefined : String(options.owner);

	const workspace = await accounts.createWorkspace(args.slug ?? '', environment, owner);

	const owned = owner === undefined ? '' : `, owned by ${owner}`;

	console.log(`Created workspace ${workspace.slug} (ID ${workspace.id})${owned}.`);
}

async function resetMfa(app: StrataAppConfig, { args, environment }: CommandInput): Promise<void> {
	const { email } = validateObject(
		{ email: args['account-email'] },
		{ email: [rule.required(), rule.string(), rule.email()] },
	);

	const accounts = await applicationAccounts(app);

	if (!accounts.resetMfa) {
		throw new Error('This application does not configure MFA recovery.');
	}

	await accounts.resetMfa(email, environment);
	console.log('MFA reset. The account must sign in and enroll a new factor.');
}

async function rotateEncryption(
	app: StrataAppConfig,
	{ environment }: CommandInput,
): Promise<void> {
	const application = await loadApplication(app);

	const changed = await application.rotateEncryption(environment);

	console.log(
		changed === undefined
			? 'Nothing to rotate: nothing is encrypted.'
			: `Encryption rotation complete: ${changed} value(s) rewritten, audit passed.`,
	);
}

export { createWorkspace, provisionAdmin, resetMfa, rotateEncryption };
