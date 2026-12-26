import { parseArgs } from 'node:util';

import type { AccountCommands } from '#bootstrap/application';
import { isProductionEnv } from '#core/runtime/appEnv';
import { rule, validateObject } from '#core/validation/rules';

import { runInitialAdminCommand } from '../initialAdmin.ts';
import { loadApplication } from '../loadApplication.ts';
import type { StrataAppConfig } from '../types.ts';

/** The account commands of the application's auth configuration. */
async function applicationAccounts(app: StrataAppConfig): Promise<AccountCommands> {
	const { accountCommands } = await loadApplication(app);

	if (!accountCommands) {
		throw new Error('This application has no accounts: defineApplication has no auth.');
	}

	return accountCommands;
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
			'This application does not provision an initial admin: it needs email verification, MFA and the initial_admin_provisioning migration.',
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
	const {
		values: { owner },
		positionals,
	} = parseArgs({ args, options: { owner: { type: 'string' } }, allowPositionals: true });

	const [slug] = positionals;

	if (positionals.length !== 1 || !slug) {
		throw new Error('workspace:create takes one workspace slug.');
	}

	const { createWorkspace } = await applicationAccounts(app);

	if (!createWorkspace) {
		throw new Error('This application does not configure workspace accounts.');
	}

	const workspace = await createWorkspace(slug, Object.freeze({ ...process.env }), owner);

	const owned = owner === undefined ? '' : `, owned by ${owner}`;

	console.log(`Created workspace ${workspace.slug} (ID ${workspace.id})${owned}.`);
}

async function resetMfaCommand(app: StrataAppConfig, args: string[]): Promise<void> {
	if (args.length !== 1) {
		throw new Error('auth:reset-mfa takes one account email.');
	}

	const { email } = validateObject(
		{ email: args[0] },
		{ email: [rule.required(), rule.string(), rule.email()] },
	);

	const { resetMfa } = await applicationAccounts(app);

	if (!resetMfa) {
		throw new Error('This application does not configure MFA recovery.');
	}

	await resetMfa(email, Object.freeze({ ...process.env }));
	console.log('MFA reset. The account must sign in and enroll a new factor.');
}

async function encryptionRotateCommand(app: StrataAppConfig): Promise<void> {
	const { rotateEncryption } = await loadApplication(app);

	const changed = await rotateEncryption(Object.freeze({ ...process.env }));

	console.log(
		changed === undefined
			? 'Nothing to rotate: nothing is encrypted.'
			: `Encryption rotation complete: ${changed} value(s) rewritten, audit passed.`,
	);
}

export { createWorkspaceCommand, encryptionRotateCommand, provisionAdminCommand, resetMfaCommand };
