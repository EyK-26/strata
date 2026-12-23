import { expect, test } from 'bun:test';

import { createTenantRunner } from '@getstrata/bootstrap/auth/accountWorkflows';
import {
	acceptWorkspaceInvite,
	listWorkspaceInvitations,
} from '@getstrata/bootstrap/membershipService';
import type { MailMessage } from '@getstrata/core/mail/mailer';

import type { AccountRequestPorts } from '../../../src/bootstrap/auth/accountFlows';
import { createAccountProfile } from '../../../src/bootstrap/auth/accountProfile';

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
	failures: { send?: Error; release?: Error } = {},
) {
	const released: unknown[] = [];

	const mailed: MailMessage[] = [];

	const statements: { text: string; params: unknown[] }[] = [];

	const database = {
		afterCommit(work: () => Promise<void>) {
			void work();
		},
		execute: async ({ text, params }: { text: string; params: unknown[] }) => {
			statements.push({ text, params });

			if (text.startsWith('SELECT role FROM workspace_memberships')) {
				return [{ role: 'owner' }];
			}

			if (text.startsWith('SELECT email_lookup FROM workspace_invitation_mail')) {
				return rows.sent ?? [];
			}

			if (text.startsWith('SELECT email_lookup, email, role')) {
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
			if (failures.release) {
				throw failures.release;
			}

			await work({
				execute: async ({ params }: { params: unknown[] }) => {
					released.push([tenantId, ...params]);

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
		config: { appUrl: 'https://app.example.test' },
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
		released,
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
				email_lookup: 'lookup:new@example.test',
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

test('a failed delivery releases the mail claim, and a failed release is only logged', async () => {
	const invite = { action: 'invite', email: 'new@example.test', role: 'member' } as const;

	const send = new Error('relay unavailable');

	const failed = workflows({}, { send });

	expect(await failed.changeWorkspaceMembership(failed.ports(), actor, invite)).toBe(true);
	await Bun.sleep(0);
	expect(failed.released).toEqual([[3, 'lookup:new@example.test']]);

	const stuck = workflows({}, { send, release: new Error('database unavailable') });

	expect(await stuck.changeWorkspaceMembership(stuck.ports(), actor, invite)).toBe(true);
	await Bun.sleep(0);
	expect(stuck.released).toEqual([]);
});

test('an invitation the running keys cannot read or match is removed, not listed', async () => {
	const at = new Date('2026-01-01T00:00:00Z');

	const row = (email_lookup: string, email: string) => ({
		email_lookup,
		email,
		role: 'member',
		created_at: at,
		expires_at: at,
	});

	const flows = workflows({
		listed: [
			row('lookup:a@example.test', 'unreadable:a'),
			row('lookup:b@example.test', 'stored:b@example.test'),
			row('older-lookup', 'stored:c@example.test'),
		],
	});

	const listed = await flows.workspaceInvitations(flows.ports(), actor);

	expect(listed.map(({ email }) => email)).toEqual(['b@example.test']);
	expect(
		flows.statements
			.filter(({ text }) => text.includes('AND email = $2'))
			.map(({ params }) => params),
	).toEqual([
		['lookup:a@example.test', 'unreadable:a'],
		['older-lookup', 'stored:c@example.test'],
	]);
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

	expect(await listWorkspaceInvitations(session, actor)).toEqual([]);
	expect(
		await acceptWorkspaceInvite(session, { ...actor, emailVerifiedAt: new Date(), isActive: true }),
	).toBe(true);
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
