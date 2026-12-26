import { expect, spyOn, test } from 'bun:test';

import { createTenantRunner } from '#bootstrap/auth/accountWorkflows';
import {
	acceptWorkspaceInvite,
	listWorkspaceInvitations,
	parseWorkspaceChange,
} from '#bootstrap/membershipService';
import { createFieldEncryptionCodec } from '#core/crypto/fieldEncryption';
import { appLogger } from '#core/logging/logger';
import type { MailMessage } from '#core/mail/mailer';

import type { AccountRequestPorts } from '../../../src/bootstrap/auth/accountFlows';
import { createAccountProfile } from '../../../src/bootstrap/auth/accountProfile';
import { createWorkspaceOrigin } from '../../../src/bootstrap/workspaceOrigin';

const actor = {
	id: 1,
	isActive: true,
	authVersion: 0,
	mfaEnabled: true,
	emailVerifiedAt: new Date(),
};

type Profile = Parameters<typeof createAccountProfile>;

function workflows(
	rows: { sent?: unknown[]; listed?: unknown[] } = {},
	failures: { send?: Error; delay?: Error } = {},
	codec?: ReturnType<typeof createFieldEncryptionCodec>,
) {
	const delayed: unknown[] = [];

	const effects: Promise<void>[] = [];

	const mailed: MailMessage[] = [];

	const statements: { text: string; params: unknown[] }[] = [];

	const database = {
		afterCommit(work: () => Promise<void>) {
			effects.push(work());
		},
		execute: async ({ text, params }: { text: string; params: unknown[] }) => {
			statements.push({ text, params });

			if (text.startsWith('SELECT role FROM workspace_memberships')) {
				return [{ role: 'owner' }];
			}

			if (text.startsWith('SELECT email_lookup FROM workspace_invitation_mail')) {
				return rows.sent ?? [];
			}

			if (text.startsWith('SELECT id, email, role')) {
				return rows.listed ?? [];
			}

			return text.includes('RETURNING') ? [{ email_lookup: 'x' }] : [];
		},
	};

	const context = {
		mail: {
			send: async (message: MailMessage) => {
				if (failures.send) {
					throw failures.send;
				}

				mailed.push(message);
			},
		},
		runInTenant: async (tenantId: number, work: (child: unknown) => Promise<void>) => {
			if (failures.delay) {
				throw failures.delay;
			}

			await work({
				execute: async ({ params }: { params: unknown[] }) => {
					delayed.push([tenantId, ...params]);

					return [];
				},
			});
		},
		accounts: {
			emailIdentifier: (email: string) => `lookup:${email}`,
			emailColumns: (email: string) => ({ email: `stored:${email}` }),
			revealEmail: (email: string) => {
				if (email.startsWith('unreadable:')) {
					throw new Error('Unknown key.');
				}

				return email.replace('stored:', '');
			},
		},
		...(codec
			? {
					accounts: {
						revealEmail: (stored: string) => codec.revealEmail(stored),
						emailIdentifier: (email: string) => codec.emailLookupForQuery(email),
					},
				}
			: {}),
		config: { appUrl: 'https://app.example.test' },
		workspaceOrigin: createWorkspaceOrigin('https://app.example.test', {
			subdomains: true,
			resolveTenantId: async (host) => (host.startsWith('acme.') ? 3 : null),
		}),
	} as unknown as Profile[0];

	const unused = {} as unknown;

	return {
		...createAccountProfile(
			context,
			unused as Profile[1],
			unused as Profile[2],
			unused as Profile[3],
			unused as Profile[4],
			unused as Profile[5],
		),
		mailed,
		delayed,
		/** Settles the work deferred until commit, and fails with what it failed with. */
		committed: () => Promise.all(effects),
		statements,
		ports: (workspaceHostname?: string) =>
			({
				database,
				established: { tenant: { id: 3, slug: 'acme' }, workspaceHostname },
			}) as unknown as AccountRequestPorts,
	};
}

test('an invitation stores the address as accounts do and mails the workspace host', async () => {
	const flows = workflows();

	await flows.changeWorkspaceMembership(flows.ports('acme.example.test'), actor, {
		action: 'invite',
		email: ' New@Example.test ',
		role: 'member',
	});
	await Bun.sleep(0);

	expect(flows.mailed).toHaveLength(1);
	expect(flows.mailed[0]).toMatchObject({ to: 'new@example.test' });
	expect(flows.mailed[0]?.body).toContain('the workspace "acme"');
	expect(flows.mailed[0]?.body).toContain('https://acme.example.test\n');
	expect(
		flows.statements.find(({ text }) => text.includes('INTO workspace_invitations'))?.params,
	).toEqual(['lookup:new@example.test', 'stored:new@example.test', 'member', 7, 'owner']);
});

test('an address mailed within the window is recorded without more mail', async () => {
	const flows = workflows({ sent: [{ email_lookup: 'lookup:new@example.test' }] });

	const invite = { action: 'invite', email: 'new@example.test', role: 'member' } as const;

	expect(await flows.changeWorkspaceMembership(flows.ports(), actor, invite)).toBe(true);
	expect(flows.mailed).toEqual([]);
});

test('a revocation names the lookup, and listed addresses are revealed', async () => {
	const invitedAt = new Date('2026-01-01T00:00:00Z');

	const flows = workflows({
		listed: [
			{
				id: 'first',
				email: 'stored:new@example.test',
				role: 'admin',
				created_at: invitedAt,
				expires_at: invitedAt,
			},
		],
	});

	await flows.changeWorkspaceMembership(flows.ports(), actor, {
		action: 'revoke',
		email: 'new@example.test',
	});
	expect(flows.statements.at(-1)?.params).toEqual(['lookup:new@example.test', 'owner']);
	expect(await flows.workspaceInvitations(flows.ports(), actor)).toEqual([
		{
			id: 'first',
			email: 'new@example.test',
			role: 'admin',
			invitedAt: invitedAt.toISOString(),
			expiresAt: invitedAt.toISOString(),
		},
	]);
});

test('a workspace at its mail limit refuses a new address', async () => {
	const flows = workflows({
		sent: Array.from({ length: 50 }, (_, index) => ({ email_lookup: `lookup:${index}` })),
	});

	await expect(
		flows.changeWorkspaceMembership(flows.ports(), actor, {
			action: 'invite',
			email: 'new@example.test',
			role: 'member',
		}),
	).rejects.toMatchObject({ status: 429 });
	expect(flows.mailed).toEqual([]);
});

test('a failed delivery shortens the mail claim, and a failure to do so is only logged', async () => {
	const invite = { action: 'invite', email: 'new@example.test', role: 'member' } as const;

	const send = new Error('relay unavailable');

	const failed = workflows({}, { send });

	expect(await failed.changeWorkspaceMembership(failed.ports(), actor, invite)).toBe(true);
	await Bun.sleep(0);
	// The claim stays, dated so that it lapses five minutes from now.
	expect(failed.delayed).toEqual([[3, 'lookup:new@example.test', 3300]]);

	const stuck = workflows({}, { send, delay: new Error('database unavailable') });

	expect(await stuck.changeWorkspaceMembership(stuck.ports(), actor, invite)).toBe(true);
	await Bun.sleep(0);
	expect(stuck.delayed).toEqual([]);
});

test('a member change reaches the helper as sent', async () => {
	const flows = workflows();

	await flows.changeWorkspaceMembership(flows.ports(), actor, { action: 'suspend', userId: 9 });

	expect(flows.statements.some(({ params }) => params.includes(9))).toBe(true);
});

test('listing and accepting open a transaction of their own outside one', async () => {
	const statements: string[] = [];

	const transaction = {
		afterCommit() {},
		async execute({ text }: { text: string }) {
			statements.push(text);

			return text.includes('FROM workspace_memberships') ? [{ role: 'owner' }] : [];
		},
	};

	let opened = 0;

	const session = {
		async transaction<T>(work: (child: typeof transaction) => Promise<T>) {
			opened++;

			return work(transaction);
		},
	} as unknown as Parameters<typeof listWorkspaceInvitations>[0];

	const claimStatements = () =>
		statements.filter((text) => text.includes('workspace_invitation_mail'));

	expect(await listWorkspaceInvitations(session, actor)).toEqual([]);
	expect(claimStatements()).toHaveLength(1);
	expect(
		await acceptWorkspaceInvite(session, { ...actor, emailVerifiedAt: new Date(), isActive: true }),
	).toBe(true);
	// The accepting account's scope cannot see the workspace's mail claims.
	expect(claimStatements()).toHaveLength(1);
	expect(opened).toBe(2);
});

test('the tenant runner opens a system command scoped to the workspace', async () => {
	const seen: unknown[] = [];

	const child = {};

	const invoke = (async (envelope: unknown, work: (ports: unknown) => Promise<unknown>) => {
		seen.push(envelope);

		return work({
			database: 'root',
			policy: {
				run: async (database: unknown, scope: unknown, body: (tx: unknown) => Promise<void>) => {
					seen.push([database, scope]);
					await body(child);
				},
			},
		});
	}) as unknown as Parameters<typeof createTenantRunner>[0];

	await createTenantRunner(invoke)(3, async (database) => {
		seen.push(database === child);
	});

	expect(seen).toEqual([
		{
			kind: 'command',
			tenant: { id: 3 },
			actor: { kind: 'system', policy: 'auth.invitation-mail' },
		},
		['root', { kind: 'tenant', tenantId: 3 }],
		true,
	]);
});

const keyId = (id: string) => ({ [id]: Buffer.alloc(32, id).toString('base64') });

function keys(change: Record<string, string> = {}) {
	return {
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			version: 2,
			activeKeyId: 'first',
			encryptionKeys: keyId('first'),
			lookupKey: Buffer.alloc(32, 'lookup').toString('base64'),
		}),
		...change,
	};
}

const written = createFieldEncryptionCodec(keys());

const otherKeyring = (overrides: object) =>
	keys({
		KMS_ENCRYPTION_KEYRING: JSON.stringify({
			...JSON.parse(keys().KMS_ENCRYPTION_KEYRING),
			...overrides,
		}),
	});

test.each([
	[
		'a keyring without the earlier key',
		otherKeyring({ activeKeyId: 'second', encryptionKeys: keyId('second') }),
		null,
	],
	['no keyring', {}, null],
	[
		'field encryption switched off',
		keys({ FEATURE_FIELD_ENCRYPTION: 'false' }),
		'new@example.test',
	],
	[
		'another lookup key',
		otherKeyring({ lookupKey: Buffer.alloc(32, 'other').toString('base64') }),
		'new@example.test',
	],
])('listing under %s keeps the invitation', async (_, environment, email) => {
	const at = new Date('2026-01-01T00:00:00Z');

	const stored = written.protectEmail('new@example.test').storedEmail;

	const flows = workflows(
		{ listed: [{ id: 'first', email: stored, role: 'member', created_at: at, expires_at: at }] },
		{},
		createFieldEncryptionCodec(environment),
	);

	const warn = spyOn(appLogger, 'warn');

	try {
		expect(await flows.workspaceInvitations(flows.ports(), actor)).toMatchObject([
			{ id: 'first', email },
		]);
		expect(warn.mock.calls).toEqual(
			email ? [] : [['Unreadable workspace invitations', { tenantId: 3, count: 1 }]],
		);
	} finally {
		warn.mockRestore();
	}

	// Only what has expired is removed.
	expect(
		flows.statements.filter(
			({ text }) =>
				text.includes('DELETE FROM workspace_invitations') && !text.includes('expires_at'),
		),
	).toEqual([]);
});

test('a revocation by id names one invitation', async () => {
	const invitationId = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';

	expect(parseWorkspaceChange({ action: 'revoke', invitationId })).toEqual({
		action: 'revoke',
		invitationId,
	});

	for (const payload of [
		{ action: 'revoke', invitationId: 'first' },
		{ action: 'revoke', invitationId: 7 },
		{ action: 'revoke', invitationId, email: 'new@example.test' },
	]) {
		expect(() => parseWorkspaceChange(payload)).toThrow('Name an invitation');
	}

	const flows = workflows();

	await flows.changeWorkspaceMembership(flows.ports(), actor, { action: 'revoke', invitationId });
	expect(flows.statements.at(-1)?.text).toContain('AND id = $1');
	expect(flows.statements.at(-1)?.params).toEqual([invitationId, 'owner']);
});

test('a log writer that throws changes no outcome', async () => {
	const sink = () => {
		throw new Error('log sink unavailable');
	};

	const error = spyOn(appLogger, 'error').mockImplementation(sink);

	const warn = spyOn(appLogger, 'warn').mockImplementation(sink);

	try {
		const at = new Date('2026-01-01T00:00:00Z');

		const flows = workflows(
			{
				listed: [
					{ id: 'first', email: 'unreadable:a', role: 'member', created_at: at, expires_at: at },
				],
			},
			{ send: new Error('relay unavailable'), delay: new Error('database unavailable') },
		);

		const invite = { action: 'invite', email: 'new@example.test', role: 'member' } as const;

		expect(await flows.changeWorkspaceMembership(flows.ports(), actor, invite)).toBe(true);
		await flows.committed();
		expect(await flows.workspaceInvitations(flows.ports(), actor)).toMatchObject([{ email: null }]);
		expect(error.mock.calls).toHaveLength(2);
		expect(warn.mock.calls).toHaveLength(1);
	} finally {
		error.mockRestore();
		warn.mockRestore();
	}
});
