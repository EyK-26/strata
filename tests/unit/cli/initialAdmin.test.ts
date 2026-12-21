import { expect, test } from 'bun:test';

import { type InitialAdminInput, runInitialAdminCommand } from '@getstrata/cli/initialAdmin';

import { compileStarterFeatures } from '../../../packages/strata-starter/src/featurePlan.ts';
import { renderInitialAdminMigration } from '../../../packages/strata-starter/src/renderInitialAdmin.ts';
import { AUTH_STACKS } from '../../../packages/strata-starter/src/types.ts';
import { fixtureLayers, parseFixtureArgs, publicAuthFlags } from '../../helpers/starterFixture.ts';

const args = [
	'--email',
	' Operator@Example.test ',
	'--name',
	'Initial Operator',
	'--password-stdin',
];

const secret = 'unique-private-bootstrap-secret';

async function* input(value = secret) {
	yield new TextEncoder().encode(value);
}

test('initial admin input normalizes identity, preserves secret whitespace, and supports one final CRLF', async () => {
	let result: InitialAdminInput | undefined;

	await runInitialAdminCommand(args, {
		tenantRequired: false,
		input: input(` ${secret} \r\n`),
		provision: async (value) => {
			result = value;
		},
	});
	expect(result).toEqual({
		email: 'operator@example.test',
		name: 'Initial Operator',
		password: ` ${secret} `,
		tenantId: undefined,
	});
});

test('invalid options and secrets fail before any provisioning callback', async () => {
	let calls = 0;

	for (const [flags, value, tenantRequired] of [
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
		[[...args, '--tenant', '1e2'], secret, true],
		[[...args, '--tenant', '9007199254740992'], secret, true],
		[[...args, '--tenant', '1'], secret, false],
		[['--email', 'invalid', '--name', 'Name', '--password-stdin'], secret, false],
	] as const) {
		await expect(
			runInitialAdminCommand([...flags], {
				tenantRequired,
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
				tenantRequired: false,
				input: stream,
				provision: async () => {
					calls++;
				},
			}),
		).rejects.toBeInstanceOf(Error);
	}

	expect(calls).toBe(0);
});

test('tenant selection is explicit and credential-bearing provider errors are redacted', async () => {
	await expect(
		runInitialAdminCommand([...args, '--tenant', '12'], {
			tenantRequired: true,
			input: input(),
			provision: async (value) => {
				expect(value.tenantId).toBe(12);
				throw new Error(`SQL driver included ${secret}`);
			},
		}),
	).rejects.toThrow('Initial-admin provisioning failed.');
	try {
		await runInitialAdminCommand(args, {
			tenantRequired: false,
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

test('only fully equipped account starters generate the one-time admin claim migration', () => {
	for (const auth of AUTH_STACKS) {
		const layers = fixtureLayers(
			parseFixtureArgs(['admin-test', ...publicAuthFlags(auth), '--yes']),
		);

		expect(layers.auth).toBe(auth);
		expect(renderInitialAdminMigration(compileStarterFeatures(layers))).toContain(
			'table.integer("id").primary()',
		);
	}
});

test.each([[], ['--mfa'], ['--email-verification']].map((flags) => ({ flags })))(
	'incomplete custom account profile has no admin claim table %j',
	({ flags }) => {
		const plan = compileStarterFeatures(
			fixtureLayers(parseFixtureArgs(['admin-test', '--auth=cookie', ...flags])),
		);

		expect(renderInitialAdminMigration(plan)).toBeNull();
	},
);

test('invalid operator names are refused before consuming the secret', async () => {
	let reads = 0;

	async function* unread() {
		reads++;
		yield new TextEncoder().encode(secret);
	}

	for (const name of [' ', 'a'.repeat(201), 'Operator\u0007']) {
		await expect(
			runInitialAdminCommand(
				['--email', 'operator@example.test', '--name', name, '--password-stdin'],
				{
					tenantRequired: false,
					input: unread(),
					provision: async () => {
						throw new Error('an invalid identity cannot be provisioned');
					},
				},
			),
		).rejects.toThrow('A nonempty initial-admin name without control characters is required.');
	}

	expect(reads).toBe(0);
});
