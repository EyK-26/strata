import { expect, spyOn, test } from 'bun:test';

import { createTenantRunner } from '#bootstrap/auth/accountWorkflows';
import {
	acceptWorkspaceInvite,
	listWorkspaceInvitations,
	parseWorkspaceChange,
} from '#bootstrap/membershipService';
import { PersistenceError } from '#core/database/errors';
import { hasValidSignature, temporarySignedUrl } from '#core/http/signedUrl';
import { appLogger } from '#core/logging/logger';
import type { MailMessage } from '#core/mail/mailer';

import type { AccountRequestPorts } from '../../../src/bootstrap/auth/accountFlows';
import { createAccountInvitations } from '../../../src/bootstrap/auth/accountInvitations';
import { createWorkspaceOrigin } from '../../../src/bootstrap/workspaceOrigin';
import { emailCipher } from '../../helpers/emailCipher';

const actor = {
	id: 1,
	isActive: true,
	authVersion: 0,
	mfaEnabled: true,
	emailVerifiedAt: new Date(),
};

const INVITATION = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';

const SECRET = 's'.repeat(48);

/** The one link of a mail body, which the workspace it was made in alone accepts. */
function linkOf(body: string | undefined): URL {
	const link = new URL(/https:\/\/\S+/.exec(body ?? '')?.[0] ?? '');

	link.pathname = '/invitation';

	expect(hasValidSignature(link, SECRET, { workspace: 3 })).toBe(true);
	expect(hasValidSignature(link, SECRET, { workspace: 4 })).toBe(false);
	expect(link.searchParams.get('invitation')).toBe(INVITATION);
	// The link is good as long as the invitation it names.
	expect(Number(link.searchParams.get('expires'))).toBeGreaterThan(
		Date.now() / 1000 + 7 * 86_400 - 60,
	);

	return link;
}

type Invitations = Parameters<typeof createAccountInvitations>;

function workflows(
	rows: { sent?: unknown[]; listed?: unknown[] } = {},
	failures: { send?: Error; delay?: Error } = {},
	codec?: ReturnType<typeof emailCipher>,
	ssoRequired = false,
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

			if (text.startsWith('SELECT email_lookup FROM workspace_invitations')) {
				return rows.sent ?? [];
			}

			if (text.startsWith('SELECT id, email, role')) {
				return rows.listed ?? [];
			}

			return text.includes('RETURNING') ? [{ id: INVITATION, email_lookup: 'x' }] : [];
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
			storedEmailColumns: (email: string) => ({ email: `stored:${email}` }),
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
		config: {
			appUrl: 'https://app.example.test',
			enterpriseSsoRequired: () => ssoRequired,
			signatureSecret: SECRET,
		},
		workspaceOrigin: createWorkspaceOrigin('https://app.example.test', {
			subdomains: true,
			resolveTenantId: async (host) => (host.startsWith('acme.') ? 3 : null),
		}),
	} as unknown as Invitations[0];

	const unused = {} as unknown;

	return {
		...createAccountInvitations(
			context,
			unused as Invitations[1],
			unused as Invitations[2],
			unused as Invitations[3],
			unused as Invitations[4],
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
	// Without browser pages the mail names the routes that take the query of the signed link.
	const body = flows.mailed[0]?.body ?? '';

	const { search } = linkOf(body);

	expect(body).toContain(
		`create an account: POST https://acme.example.test/api/v1/auth/register${search}\n`,
	);
	expect(body).toContain(
		`sign in and accept: POST https://acme.example.test/api/v1/auth/workspace-invitation${search}\n`,
	);
	expect(
		flows.statements.find(({ text }) => text.includes('INTO workspace_invitations'))?.params,
	).toEqual(['lookup:new@example.test', 'stored:new@example.test', 'member', 7, 'owner', true]);
});

test('with browser pages the invitation mail links to the page on the workspace host', async () => {
	const flows = workflows();

	await flows.changeWorkspaceMembership(
		flows.ports('acme.example.test'),
		actor,
		{ action: 'invite', email: 'new@example.test', role: 'member' },
		{ linkToPage: true },
	);
	await Bun.sleep(0);

	expect(flows.mailed[0]?.body).toContain('\n\nhttps://acme.example.test/invitation?');
	linkOf(flows.mailed[0]?.body);
	expect(flows.mailed[0]?.body).not.toContain('/api/');
});

test('a workspace that requires single sign-on does not offer registration in the mail', async () => {
	for (const [linkToPage, wording] of [
		[true, 'Open this page within 7 days'],
		[false, 'Sign in and accept the invitation'],
	] as const) {
		const flows = workflows({}, {}, undefined, true);

		await flows.changeWorkspaceMembership(
			flows.ports(),
			actor,
			{ action: 'invite', email: 'new@example.test', role: 'member' },
			{ linkToPage },
		);
		await Bun.sleep(0);

		expect(flows.mailed[0]?.body).toContain(wording);
		expect(flows.mailed[0]?.body).not.toContain('/api/v1/auth/register');
	}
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

test('a failed delivery shortens the mail window, and a failure to do so is only logged', async () => {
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

	const purges = () =>
		statements.filter((text) => text.startsWith('DELETE FROM workspace_invitations'));

	expect(await listWorkspaceInvitations(session, actor)).toEqual([]);
	expect(purges()).toHaveLength(1);
	expect(
		await acceptWorkspaceInvite(session, { ...actor, emailVerifiedAt: new Date(), isActive: true }),
	).toBe(true);
	// Only a workspace's own scope removes invitations; accepting ends one.
	expect(purges()).toHaveLength(1);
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

const written = emailCipher(keys());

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
		emailCipher(environment),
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

test('the invitation page is told nothing for a session the account has moved past', async () => {
	const identity = {
		withAccount: async (
			ports: AccountRequestPorts,
			_id: number,
			work: (record: unknown, child: AccountRequestPorts) => Promise<unknown>,
		) => work({ id: 9, auth_version: 2, email_verified_at: new Date() }, ports),
	};

	const unused = {} as unknown;

	const invitations = createAccountInvitations(
		{} as Invitations[0],
		unused as Invitations[1],
		unused as Invitations[2],
		identity as unknown as Invitations[3],
		unused as Invitations[4],
	);

	await expect(
		invitations.workspaceInvitationState({} as AccountRequestPorts, {
			id: 9,
			authVersion: 1,
		}),
	).rejects.toThrow('Account changed. Sign in again.');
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

test('a link to an address the running keys cannot read is closed', async () => {
	const identity = { openInvitation: async () => 'unreadable:retired' };

	const invitations = createAccountInvitations(
		{
			workspace: {},
			config: { signatureSecret: SECRET },
			accounts: {
				revealEmail: () => {
					throw new Error('Unknown key.');
				},
			},
		} as unknown as Invitations[0],
		{} as Invitations[1],
		{} as Invitations[2],
		identity as unknown as Invitations[3],
		{} as Invitations[4],
	);

	const signed = temporarySignedUrl('/invitation', 60, { invitation: INVITATION }, SECRET, {
		workspace: 3,
	});

	expect(
		await invitations.linkedInvitation(
			{ established: { tenant: { id: 3 } } } as unknown as AccountRequestPorts,
			new Request(`https://acme.example.test${signed}`),
		),
	).toBe('closed');
});

test('a browser is not signed in to an account that is gone', async () => {
	const identity = {
		withAccount: async (
			ports: AccountRequestPorts,
			_id: number,
			work: (record: null, child: AccountRequestPorts) => Promise<unknown>,
		) => work(null, ports),
	};

	const invitations = createAccountInvitations(
		{} as Invitations[0],
		{} as Invitations[1],
		{} as Invitations[2],
		identity as unknown as Invitations[3],
		{} as Invitations[4],
	);

	await expect(
		invitations.signInRegistered({} as AccountRequestPorts, new Request('https://a.test'), 9),
	).rejects.toThrow('Account changed. Sign in again.');
});

test('a workspace that requires single sign-on serves no password sign-up', async () => {
	const invitations = createAccountInvitations(
		{
			workspace: {},
			config: { enterpriseSsoRequired: () => true, signatureSecret: SECRET },
			accounts: {
				revealEmail: (stored: string) => stored,
				directory: () => ({ findByEmail: async () => null }),
			},
		} as unknown as Invitations[0],
		{} as Invitations[1],
		{} as Invitations[2],
		{ openInvitation: async () => 'new@example.test' } as unknown as Invitations[3],
		{} as Invitations[4],
	);

	const ports = { established: { tenant: { id: 3 } } } as unknown as AccountRequestPorts;

	const signed = temporarySignedUrl('/invitation', 60, { invitation: INVITATION }, SECRET, {
		workspace: 3,
	});

	expect(await invitations.registration(ports, new Request(`https://a.test${signed}`))).toBeNull();
});

test('a sign-up through a link records the verification once, and only when it commits', async () => {
	const recorded: unknown[] = [];

	let outcome: () => Promise<number> = async () => 9;

	const invitations = createAccountInvitations(
		{
			accounts: {
				emailIdentifier: (email: string) => email,
				directory: () => ({ findByEmail: async () => ({ id: 4 }) }),
			},
		} as unknown as Invitations[0],
		{} as Invitations[1],
		{} as Invitations[2],
		{
			runAuthWrite: () => outcome(),
			recordSuccess: (_ports: unknown, action: string, mechanism: string) => {
				recorded.push([action, mechanism]);
			},
		} as unknown as Invitations[3],
		{} as Invitations[4],
	);

	const signUp = () =>
		invitations.registerInvited(
			{ established: { tenant: { id: 3 } } } as unknown as AccountRequestPorts,
			{ email: 'new@example.test', registered: false },
			{ name: 'New', password: 'Long-enough-password' },
		);

	expect(await signUp()).toEqual({ status: 'joined', id: 9 });
	expect(recorded).toEqual([['email-verification', 'signed-link']]);

	outcome = async () => {
		throw new Error('rolled back');
	};

	await expect(signUp()).rejects.toThrow('rolled back');
	outcome = async () => {
		throw new PersistenceError('DATABASE_UNIQUE_CONSTRAINT');
	};

	expect(await signUp()).toEqual({ status: 'duplicate' });
	expect(recorded).toHaveLength(1);
});

test('joining through the link of an unproven address records its verification', async () => {
	const recorded: unknown[] = [];

	const saved: unknown[] = [];

	const account = {
		set: (key: string) => {
			saved.push(key);

			return account;
		},
		save: async () => {},
	};

	const ports = {
		established: { tenant: { id: 3 } },
		database: {
			dialect: { timestampValue: (value: Date) => value.toISOString() },
			model: () => ({ findOrFail: async () => account }),
			execute: async () => [],
			afterCommit: () => {},
		},
	} as unknown as AccountRequestPorts;

	const invitations = createAccountInvitations(
		{
			workspace: {},
			config: { signatureSecret: SECRET },
			accounts: {
				revealEmail: (email: string) => email,
				directory: () => ({ findByEmail: async () => ({ id: 4 }) }),
			},
		} as unknown as Invitations[0],
		{} as Invitations[1],
		{} as Invitations[2],
		{
			openInvitation: async () => 'new@example.test',
			withAccount: (_ports: unknown, _id: number, work: (...args: unknown[]) => unknown) =>
				work({ id: 4, email: 'new@example.test', auth_version: 0, is_active: true }, ports),
			recordSuccess: (_ports: unknown, action: string, mechanism: string) => {
				recorded.push([action, mechanism]);
			},
		} as unknown as Invitations[3],
		{} as Invitations[4],
	);

	const signed = temporarySignedUrl('/invitation', 60, { invitation: INVITATION }, SECRET, {
		workspace: 3,
	});

	await invitations.acceptWorkspaceInvitation(ports, new Request(`https://a.test${signed}`), {
		id: 4,
		authVersion: 0,
	});

	expect(saved).toEqual(['email_verified_at']);
	expect(recorded).toEqual([['email-verification', 'signed-link']]);
});
