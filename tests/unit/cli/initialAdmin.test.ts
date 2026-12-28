import { expect, test } from 'bun:test';

import { type InitialAdminInput, runInitialAdminCommand as provision } from '#cli/initialAdmin';

import { createAccountSchemaMigration } from '../../../src/bootstrap/auth/accountSchema.ts';
import { commandInput } from '../../helpers/commandLine';

const args = [
	'--email',
	' Operator@Example.test ',
	'--name',
	'Initial Operator',
	'--password-stdin',
];

const secret = 'unique-private-bootstrap-secret';

/** `auth:provision-admin` as the command line reads it, then what the command does with it. */
async function runInitialAdminCommand(
	argv: readonly string[],
	options: Parameters<typeof provision>[1],
) {
	const { options: given } = commandInput('auth:provision-admin', argv);

	return provision(
		{
			email: String(given.email),
			name: String(given.name),
			workspace: given.workspace === undefined ? undefined : String(given.workspace),
			localMfa: given['local-mfa'] === true,
		},
		options,
	);
}

async function* input(value = secret) {
	yield new TextEncoder().encode(value);
}

test('initial admin input normalizes identity, preserves secret whitespace, and supports one final CRLF', async () => {
	let result: InitialAdminInput | undefined;

	await runInitialAdminCommand(args, {
		workspaceRequired: false,
		input: input(` ${secret} \r\n`),
		provision: async (value) => {
			result = value;
		},
	});
	expect(result).toEqual({
		email: 'operator@example.test',
		name: 'Initial Operator',
		password: ` ${secret} `,
		workspaceId: undefined,
	});
});

test('invalid options and secrets fail before any provisioning callback', async () => {
	let calls = 0;

	for (const [flags, value, workspaceRequired] of [
		[[...args, '--password', secret], secret, false],
		[[...args, '--email', 'other@example.test'], secret, false],
		[args.slice(0, -1), secret, false],
		[args, 'StrataDemo!ChangeMe', false],
		[args, 'short', false],
		[args, ' '.repeat(16), false],
		[args, '\u2003'.repeat(16), false],
		[args, '📦'.repeat(15), false],
		[args, `${secret}\nsecond-line`, false],
		[args, 'é'.repeat(129), false],
		[args, secret, true],
		[[...args, '--workspace', '1e2'], secret, true],
		[[...args, '--workspace', '9007199254740992'], secret, true],
		[[...args, '--workspace', '1'], secret, false],
		[['--email', 'invalid', '--name', 'Name', '--password-stdin'], secret, false],
	] as const) {
		await expect(
			runInitialAdminCommand(flags, {
				workspaceRequired,
				input: input(value),
				provision: async () => {
					calls++;
				},
			}),
		).rejects.toBeInstanceOf(Error);
	}

	expect(calls).toBe(0);
});

test('oversized or malformed UTF-8 input is bounded and rejected', async () => {
	let calls = 0;

	async function* huge() {
		yield new Uint8Array(259);
		throw new Error('must not keep reading');
	}

	async function* invalid() {
		yield new Uint8Array([0xff]);
	}

	for (const stream of [huge(), invalid()]) {
		await expect(
			runInitialAdminCommand(args, {
				workspaceRequired: false,
				input: stream,
				provision: async () => {
					calls++;
				},
			}),
		).rejects.toBeInstanceOf(Error);
	}

	expect(calls).toBe(0);
});

test('workspace selection is explicit and credential-bearing provider errors are redacted', async () => {
	await expect(
		runInitialAdminCommand([...args, '--workspace', '12'], {
			workspaceRequired: true,
			input: input(),
			provision: async (value) => {
				expect(value.workspaceId).toBe(12);
				throw new Error(`SQL driver included ${secret}`);
			},
		}),
	).rejects.toThrow('Initial-admin provisioning failed.');
	try {
		await runInitialAdminCommand(args, {
			workspaceRequired: false,
			input: input(),
			provision: async () => {
				throw new Error(secret);
			},
		});
	} catch (error) {
		expect(String(error)).not.toContain(secret);
		expect((error as Error).cause).toBeUndefined();
	}
});

test.each([false, true])(
	'the account schema holds the one-time admin claim rls=%p',
	async (rls) => {
		const statements: string[] = [];

		const db = { unsafe: async (sql: string) => statements.push(sql) && [] };

		await createAccountSchemaMigration('0001_account_schema', { rls }).up(db as never);

		expect(statements.join('\n')).toContain('CREATE TABLE initial_admin_provisioning');
	},
);

test('an initial admin needs a name without control characters', async () => {
	for (const name of [' ', 'a\u0007b', 'n'.repeat(201)]) {
		await expect(
			runInitialAdminCommand(['--email', 'a@example.com', '--name', name, '--password-stdin'], {
				workspaceRequired: false,
				input: input('a-long-enough-operator-password'),
				provision: async () => {
					throw new Error('must not provision');
				},
			}),
		).rejects.toThrow('A nonempty initial-admin name');
	}
});
