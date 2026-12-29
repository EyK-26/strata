/**
 * Under row-level security a signed-in identity reaches a workspace's routes only as its member,
 * whatever it signed in with and whether or not `workspaceGrants` adds abilities.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { ok } from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SQL } from 'bun';

import { defineRoutes, get, post } from '#bootstrap/routes';
import { currentAuthUser } from '#core/auth/authContext';
import { hashPassword } from '#core/auth/password';
import { Mailer } from '#core/mail/mailer';
import { generateOpenApiSpec, renderTypeScriptSdk } from '#core/openapi/generator';

import { buildApplication, defineApplication } from '../../src/bootstrap/application';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import type { ModuleServices } from '../../src/bootstrap/contracts';
import {
	type TestCalls,
	type TestHarness,
	type TestResponse,
	useApplication,
} from '../../src/bootstrap/testing';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { accountApplication, source } from '../helpers/accountApplication';
import { User } from '../helpers/accountFlowFixture';
import { ACCOUNT_PAGE_FILES, pageRoot } from '../helpers/pageRoot';
import { writeSourceTsconfig } from '../helpers/sourceTsconfig';

class WorkspaceController {
	constructor(private readonly services: ModuleServices) {}

	async store() {
		return await this.services.workspaces.create({ slug: 'mine' });
	}
}

/** Who the request runs as, read from what the handler was given. */
const who = () => {
	const user = currentAuthUser();

	return Response.json({ user: user ? user.id : null });
};

function definition(
	workspaceGrants?: { owner: string[]; admin: string[]; member: string[] },
	workspaces: object = { publicHost: async () => 1 },
	registration = true,
	emailVerification = true,
) {
	return defineApplication({
		name: 'workspace-access',
		frontend: 'react',
		webhooks: true,
		auth: defineAuth({
			model: User,
			guards: ['session', 'api'],
			registration,
			emailVerification,
			...(workspaceGrants ? { workspaceGrants } : {}),
		} as never),
		workspaces,
		routes: {
			api: defineRoutes({
				notes: get('/notes', who, { auth: 'required' }),
				write: post('/notes', who, { auth: 'required' }),
				open: get('/open', who),
				create: post('/workspaces', [WorkspaceController, 'store'], { auth: 'account' }),
			}),
			web: defineRoutes({
				page: get('/pages/notes', who, { auth: 'required' }),
				front: get('/pages/open', who),
			}),
		},
		register: {
			models: [],
			policies: [],
			jobs: [],
			listeners: [],
			providers: [],
			modules: [
				{
					name: 'ledger',
					abilities: { member: ['ledger:read'], workspace: { admin: ['ledger:close'] } },
					routes: defineRoutes({
						ledger: get('/ledger', who, { auth: 'required' }),
						read: get('/ledger/read', who, { ability: 'ledger:read' }),
						close: get('/ledger/close', who, { ability: 'ledger:close' }),
					}),
				},
			],
			schedule: () => {},
		},
	});
}

const password = `Access-${crypto.randomUUID()}`;

const PROPS_PAGE =
	'export default function Page(props) { return <main>{JSON.stringify(props)}</main>; }\n';

const root = await pageRoot({
	...ACCOUNT_PAGE_FILES,
	// What each page was given, as the test reads it back.
	'pages/auth/invitation.tsx': PROPS_PAGE,
	'pages/auth/register.tsx': PROPS_PAGE,
	'pages/auth/verify-email.tsx': PROPS_PAGE,
});

const directory = accountApplication('access', {
	rls: true,
	root,
	environment: { AUTH_BASIC_ENABLED: 'true' },
	migrations: {
		'0003_webhooks_schema': `import { createWebhooksSchemaMigration } from ${source('bootstrap/integrations/schema.ts')};
export default createWebhooksSchemaMigration('0003_webhooks_schema', { rls: true });`,
	},
});

const { environment, server } = directory;

/** As the server's superuser, in the database the application under test runs on. */
async function administer<Row>(app: TestHarness, statement: string, params: unknown[] = []) {
	const target = new URL(server);

	target.pathname = new URL(app.environment.TEST_DATABASE_URL ?? '').pathname;

	const sql = new SQL({ ...postgresUrlOptions(target.href), max: 1 });

	try {
		return [...(await sql.unsafe<Row[]>(statement, params))];
	} finally {
		await sql.close();
	}
}

/**
 * Runs `work` while the statements a trigger names wait, so that requests overlap. `waiting`
 * resolves once that many wait for a lock; `release` lets the held ones go on.
 */
async function whileHeld(
	app: TestHarness,
	trigger: string,
	work: (held: {
		waiting(count: number): Promise<void>;
		release(): Promise<unknown>;
	}) => Promise<void>,
) {
	await administer(
		app,
		`CREATE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN PERFORM pg_advisory_xact_lock(1); RETURN NEW; END $$`,
	);
	await administer(app, `CREATE TRIGGER hold ${trigger} EXECUTE FUNCTION hold()`);

	const target = new URL(server);

	target.pathname = new URL(app.environment.TEST_DATABASE_URL ?? '').pathname;

	const holder = new SQL({ ...postgresUrlOptions(target.href), max: 1 });

	const waiters = `SELECT 1 FROM pg_stat_activity
		WHERE datname = current_database() AND wait_event_type = 'Lock'`;

	try {
		await holder.unsafe('SELECT pg_advisory_lock(1)');
		await work({
			waiting: async (count) => {
				for (let round = 0; (await holder.unsafe(waiters)).length < count; round++) {
					if (round === 2_000) {
						throw new Error(`Fewer than ${count} statements wait for a lock.`);
					}

					await Bun.sleep(5);
				}
			},
			release: () => holder.unsafe('SELECT pg_advisory_unlock(1)'),
		});
	} finally {
		await holder.close();
		await administer(app, 'DROP FUNCTION hold() CASCADE');
	}
}

beforeAll(async () => {
	await directory.create();
	await writeSourceTsconfig(join(root, 'tsconfig.json'));
});

afterAll(directory.drop);

const STATES = ['member', 'admin', 'outsider', 'suspended'] as const;

describe.each([
	['without workspaceGrants', undefined],
	['with workspaceGrants', { owner: [], admin: ['extra:read'], member: [] }],
])('%s', (_label, grants) => {
	const app = useApplication({ app: definition(grants), root, environment });

	test('workspace routes admit members alone', async () => {
		const elsewhere = await app.workspace();

		const people: Record<
			string,
			{ id: number; session: TestCalls; token: TestCalls; basic: TestCalls }
		> = {};

		for (const state of STATES) {
			const account = await app.user({ password, role: state === 'admin' ? 'admin' : 'member' });

			const session = app.actingAs(account);

			const token = app.actingAs(account, {
				abilities: state === 'admin' ? ['ledger:read', 'ledger:close'] : ['ledger:read'],
			});

			const authorization = `Basic ${btoa(`${account.email}:${password}`)}`;

			// Both credentials are issued now, to a member; membership is what each request is judged by.
			(await session.get('/api/v1/auth/me')).assertOk();
			(await token.get('/api/v1/ledger/read')).assertOk();

			people[state] = {
				id: account.id,
				session,
				token,
				basic: { ...app, get: (path) => app.get(path, { headers: { authorization } }) },
			};
		}

		await administer(
			app,
			"INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')",
			[elsewhere.id, people.outsider?.id],
		);
		// The outsider's token is one of the other workspace.
		await administer(app, 'UPDATE api_tokens SET workspace_id = $1 WHERE user_id = $2', [
			elsewhere.id,
			people.outsider?.id,
		]);
		await administer(
			app,
			'DELETE FROM workspace_memberships WHERE workspace_id = 1 AND user_id = $1',
			[people.outsider?.id],
		);
		await administer(
			app,
			"UPDATE workspace_memberships SET status = 'suspended' WHERE user_id = $1",
			[people.suspended?.id],
		);

		const routes = ['/api/v1/notes', '/pages/notes', '/api/v1/ledger'];

		const open = ['/api/v1/open', '/pages/open'];

		const seen: Record<string, unknown> = {};

		const expected: Record<string, unknown> = {};

		const visit = async (label: string, client: TestCalls, path: string) => {
			const response = await client.get(path);

			seen[`${label} ${path}`] = response.status === 200 ? response.json : response.status;
		};

		for (const path of routes) {
			await visit('guest', app, path);
			expected[`guest ${path}`] = path.startsWith('/pages') ? 302 : 401;
		}

		for (const path of open) {
			await visit('guest', app, path);
			expected[`guest ${path}`] = { user: null };
		}

		for (const state of STATES) {
			const person = people[state] as Person;

			const member = state === 'member' || state === 'admin';

			// A password alone does not pass for an account with MFA.
			const credentials =
				state === 'admin'
					? (['session', 'token'] as const)
					: (['session', 'token', 'basic'] as const);

			for (const credential of credentials) {
				const client = person[credential];

				// An opaque token reaches only routes that name an ability.
				const paths = credential === 'token' ? ['/api/v1/ledger/read'] : routes;

				for (const path of paths) {
					await visit(`${state} ${credential}`, client, path);
					expected[`${state} ${credential} ${path}`] = member ? { user: person.id } : 403;
				}

				await visit(`${state} ${credential}`, client, '/api/v1/ledger/close');
				expected[`${state} ${credential} /api/v1/ledger/close`] =
					state === 'admin' ? { user: person.id } : 403;

				if (credential === 'token') {
					continue;
				}

				for (const path of open) {
					await visit(`${state} ${credential}`, client, path);
					// A guest may look, so an account that is no member does too, as a guest.
					expected[`${state} ${credential} ${path}`] = { user: member ? person.id : null };
				}
			}

			// Account routes need no membership.
			seen[`${state} account`] = (await person.session.get('/api/v1/auth/me')).status;
			expected[`${state} account`] = 200;
		}

		expect(seen).toEqual(expected);

		for (const state of ['outsider', 'suspended'] as const) {
			(await (people[state] as Person).session.post('/api/v1/notes', {})).assertForbidden();
		}
	});
});

type Person = { id: number; session: TestCalls; token: TestCalls; basic: TestCalls };

describe('without workspaceGrants', () => {
	const definitionWithoutGrants = definition();

	const app = useApplication({ app: definitionWithoutGrants, root, environment });

	test('the first owner fills the workspace, and members do not manage it', async () => {
		const { accountCommands } = await buildApplication(definitionWithoutGrants, { root });

		ok(accountCommands?.provisionInitialAdmin);

		await accountCommands.provisionInitialAdmin(
			{ email: 'owner@example.test', name: 'Owner', password, workspaceId: 1, localMfa: true },
			app.environment,
		);

		const [first] = await app.run((db) =>
			db.execute<{ id: number }>({
				text: 'SELECT user_id AS id FROM workspace_memberships',
				params: [],
			}),
		);

		ok(first);

		const owner = app.actingAs({ id: first.id, workspaceId: 1 });

		(
			await owner.post('/api/v1/workspace/memberships', {
				action: 'invite',
				email: 'joiner@example.test',
			})
		).assertStatus(202);

		// The guest registers and signs in, and is the joiner from here on.
		(
			await app.post('/api/v1/auth/register', {
				name: 'Joiner',
				email: 'joiner@example.test',
				password,
			})
		).assertStatus(201);
		await administer(
			app,
			'UPDATE users SET email_verified_at = NOW() WHERE email_verified_at IS NULL',
		);
		(await app.post('/api/v1/auth/login', { email: 'joiner@example.test', password })).assertOk();
		(await app.get('/pages/notes')).assertForbidden();

		(await app.post('/api/v1/auth/workspace-invitation', {})).assertOk();
		(await app.get('/pages/notes')).assertOk();

		(
			await app.post('/api/v1/workspace/memberships', {
				action: 'invite',
				email: 'third@example.test',
			})
		).assertForbidden();
		(await app.get('/api/v1/workspace/invitations')).assertForbidden();
		(await app.get('/api/v1/webhooks')).assertForbidden();
		(await owner.get('/api/v1/workspace/invitations')).assertOk();
		(await owner.get('/api/v1/webhooks')).assertOk();
	});
});

/** What the page of an answer was given. */
function given(response: TestResponse): Record<string, unknown> {
	if (response.status >= 500) {
		response.assertOk();
	}

	const main = /<main>([^<]*)<\/main>/.exec(response.text)?.[1];

	ok(main, `no page in a ${response.status}`);

	return JSON.parse(
		main.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&'),
	);
}

const form = (fields: Record<string, string> = {}) => new URLSearchParams(fields);

/** The link of the newest mail to an address with this subject. */
function mailed(app: TestHarness, to: string, subject: RegExp): string {
	const mail = app.mail.sent().findLast((sent) => sent.to === to && subject.test(sent.subject));

	ok(mail, `no mail to ${to} matching ${subject}`);

	return /https?:\/\/\S+/.exec(mail.body)?.[0] ?? '';
}

/** A workspace with its owner, and what its owner and its visitors do. */
async function workspaceOf(app: TestHarness, slug: string, host?: string) {
	const workspace = await app.workspace(slug);

	const owner = app.actingAs(await app.user({ role: 'owner', workspace }));

	const base = `http://${host ?? `${workspace.slug}.test.local`}`;

	const change = (command: Record<string, unknown>) =>
		owner.post(`${base}/api/v1/workspace/memberships`, command);

	return {
		id: workspace.id,
		base,
		owner,
		change,
		/** Invites an address and returns the link that was mailed to it. */
		async invite(email: string, role = 'member') {
			(await change({ action: 'invite', email, role })).assertStatus(202);

			return mailed(app, email, /invited/);
		},
		role: async (email: string) => {
			const [row] = await administer<{ role: string; status: string; verified: boolean }>(
				app,
				`SELECT m.role, m.status, u.email_verified_at IS NOT NULL AS verified FROM users u
				LEFT JOIN workspace_memberships m ON m.user_id = u.id AND m.workspace_id = $1
				WHERE u.email = $2`,
				[workspace.id, email],
			);

			return row;
		},
	};
}

/** The address of the sign-up page or route that takes the query of an invitation link. */
const sameQuery = (link: string, path: string) =>
	`${new URL(link).origin}${path}${new URL(link).search}`;

const account = { name: 'Newcomer', password };

describe.each([
	['open', true],
	['closed', false],
])('an invitation link, with registration %s', (_label, registration) => {
	const domains = new Map<string, number>();

	const app = useApplication({
		app: definition(
			undefined,
			{ subdomains: true, publicHost: async (host: string) => domains.get(host) ?? null },
			registration,
		),
		root,
		environment: { ...environment, APP_URL: 'http://test.local' },
	});

	test.each([
		['a subdomain', undefined],
		['a custom domain', 'shop.example.test'],
	])('makes a newcomer on %s a verified member with one mail and a form', async (_kind, host) => {
		const workspace = await workspaceOf(app, 'acme', host);

		domains.clear();
		domains.set('shop.example.test', workspace.id);

		const email = 'newcomer@example.test';

		const link = await workspace.invite(email, 'admin');

		expect(link.startsWith(`${workspace.base}/invitation?`)).toBe(true);
		expect(link).not.toContain('newcomer');

		const create = sameQuery(link, '/register');

		expect(given(await app.get(link))).toEqual({
			state: 'signed-out',
			workspace: expect.any(String),
			email,
			create: create.slice(workspace.base.length),
			registered: false,
		});
		expect(given(await app.get(create))).toEqual({ email });

		const sent = app.mail.sent().length;

		// The address is the invitation's, whatever the form says.
		(await app.post(create, form({ ...account, email: 'other@example.test' }))).assertRedirect('/');

		expect(await workspace.role(email)).toEqual({
			role: 'admin',
			status: 'active',
			verified: true,
		});
		expect(await workspace.role('other@example.test')).toBeUndefined();
		expect(app.mail.sent()).toHaveLength(sent);
		(await app.get(`${workspace.base}/pages/notes`)).assertOk();
		expect(given(await app.get(link)).state).toBe('member');

		// The invitation is used up: the link makes no second account.
		(await app.post(`${workspace.base}/logout`, form())).assertStatus(302);
		const closed = `/invitation${new URL(link).search}`;

		(await app.get(create)).assertRedirect(closed);
		(await app.post(create, form({ ...account, email }))).assertRedirect(closed);
		(await app.post(sameQuery(link, '/api/v1/auth/register'), account)).assertNotFound();
		expect(given(await app.get(link))).toEqual({
			state: 'signed-out',
			workspace: expect.any(String),
		});
	});

	test('signs up over JSON with the query of the link, with the role it has by then', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const email = 'json@example.test';

		const link = await workspace.invite(email);

		(await workspace.change({ action: 'revoke', email })).assertOk();
		(await workspace.change({ action: 'revoke', email })).assertNotFound();
		(await app.post(sameQuery(link, '/api/v1/auth/register'), account)).assertNotFound();

		// The first link grants what the invitation now says.
		(await workspace.change({ action: 'invite', email, role: 'admin' })).assertStatus(202);

		(await app.post(sameQuery(link, '/api/v1/auth/register'), account)).assertStatus(201);

		expect(await workspace.role(email)).toEqual({
			role: 'admin',
			status: 'active',
			verified: true,
		});
		(await app.post(`${workspace.base}/api/v1/auth/login`, { email, password })).assertOk();
	});

	test('lets an invitation be accepted for seven days', async () => {
		const workspace = await workspaceOf(app, 'acme');

		await workspace.invite('week@example.test');

		expect(
			await administer(
				app,
				'SELECT round(extract(epoch FROM expires_at - now()) / 3600)::int AS hours FROM workspace_invitations',
			),
		).toEqual([{ hours: 7 * 24 }]);
	});

	test('keeps an ended invitation through its mail window, then deletes it', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const email = 'ended@example.test';

		const change = (action: string) => workspace.change({ action, email });

		const listed = async () => {
			(await workspace.owner.get(`${workspace.base}/api/v1/workspace/invitations`)).assertOk();

			return await administer(app, 'SELECT email FROM workspace_invitations');
		};

		await workspace.invite(email);
		(await change('revoke')).assertOk();

		const sent = app.mail.sent().length;

		// Inviting again within the window mails nothing.
		(await change('invite')).assertStatus(202);
		expect(app.mail.sent()).toHaveLength(sent);
		(await change('revoke')).assertOk();
		expect(await listed()).toEqual([{ email }]);

		await administer(
			app,
			"UPDATE workspace_invitations SET mailed_at = now() - interval '2 hours'",
		);
		expect(await listed()).toEqual([]);
	});

	test('lets an administrator invite again what an owner revoked', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const email = 'again@example.test';

		await workspace.invite(email, 'admin');

		const admin = app.actingAs(
			await app.user({ role: 'admin', workspace: workspace.id, mfa: true }),
		);

		const reinvite = () =>
			admin.post(`${workspace.base}/api/v1/workspace/memberships`, { action: 'invite', email });

		(await reinvite()).assertForbidden();
		(await workspace.change({ action: 'revoke', email })).assertOk();
		(await reinvite()).assertStatus(202);
		expect(
			await administer(app, 'SELECT role FROM workspace_invitations WHERE expires_at > now()'),
		).toEqual([{ role: 'member' }]);
	});

	test('accepts in the workspace it is asked in alone', async () => {
		const first = await workspaceOf(app, 'acme');

		const second = await workspaceOf(app, 'other');

		const email = 'both@example.test';

		await first.invite(email);
		await second.invite(email);

		const user = await app.user({ email, workspace: first.id });

		await administer(app, 'DELETE FROM workspace_memberships WHERE user_id = $1', [user.id]);
		(
			await app.actingAs(user).post(`${first.base}/api/v1/auth/workspace-invitation`, {})
		).assertOk();

		expect(
			await administer(app, 'SELECT workspace_id FROM workspace_memberships WHERE user_id = $1', [
				user.id,
			]),
		).toEqual([{ workspace_id: first.id }]);
		expect(
			await administer(
				app,
				'SELECT workspace_id FROM workspace_invitations WHERE expires_at > now()',
			),
		).toEqual([{ workspace_id: second.id }]);
	});

	test('mails one address once for invitations made at once', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const sent = app.mail.sent().length;

		const answers = await Promise.all(
			[1, 2, 3, 4].map(() => workspace.change({ action: 'invite', email: 'four@example.test' })),
		);

		expect(answers.map((response) => response.status)).toEqual([202, 202, 202, 202]);
		expect(app.mail.sent()).toHaveLength(sent + 1);
	});

	test('invites while an ended invitation is invited again', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const change = (action: string, email: string) => workspace.change({ action, email });

		await workspace.invite('held@example.test');
		// Outside its mail window, so that ending it lets the next invitation delete it.
		await administer(
			app,
			"UPDATE workspace_invitations SET mailed_at = now() - interval '2 hours'",
		);
		await whileHeld(
			app,
			"BEFORE INSERT ON workspace_invitations FOR EACH ROW WHEN (NEW.email = 'held@example.test')",
			async (held) => {
				const again = change('invite', 'held@example.test').then((response) => response);

				await held.waiting(1);
				(await change('revoke', 'held@example.test')).assertOk();

				const another = change('invite', 'another@example.test').then((response) => response);

				await held.waiting(2);
				await held.release();
				expect([(await again).status, (await another).status]).toEqual([202, 202]);
			},
		);
	});

	test('removes a pending member who accepts at that moment', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const user = await app.user({ email: 'pending@example.test', workspace: workspace.id });

		await administer(
			app,
			"UPDATE workspace_memberships SET status = 'invited' WHERE user_id = $1",
			[user.id],
		);
		await whileHeld(
			app,
			'BEFORE UPDATE ON workspace_memberships FOR EACH STATEMENT',
			async (held) => {
				const accepted = app
					.actingAs(user)
					.post(`${workspace.base}/api/v1/auth/workspace-invitation`, {})
					.then((response) => response);

				await held.waiting(1);

				const removed = workspace
					.change({ action: 'remove', userId: user.id })
					.then((response) => response);

				await held.waiting(2);
				await held.release();
				expect([(await accepted).status, (await removed).status]).toEqual([200, 200]);
			},
		);
		expect(await workspace.role('pending@example.test')).toMatchObject({ role: null });
	});

	test('creates one account for two sign-ups at once', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const link = await workspace.invite('twice@example.test');

		const create = sameQuery(link, '/api/v1/auth/register');

		// Both sign-ups wait to write their account, so neither sees the other's.
		await whileHeld(app, 'BEFORE INSERT ON users FOR EACH ROW', async (held) => {
			const answers = Promise.all([app.post(create, account), app.post(create, account)]);

			await held.waiting(2);
			await held.release();
			expect((await answers).map((response) => response.status).sort()).toEqual([201, 409]);
		});

		expect(
			await administer(app, "SELECT id FROM users WHERE email = 'twice@example.test'"),
		).toHaveLength(1);
	});

	test('leaves nothing behind when joining fails', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const email = 'undone@example.test';

		const link = await workspace.invite(email);

		await administer(
			app,
			`CREATE FUNCTION refuse_membership() RETURNS trigger LANGUAGE plpgsql
			AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
		);
		await administer(
			app,
			`CREATE TRIGGER refuse_membership BEFORE INSERT ON workspace_memberships
			FOR EACH ROW EXECUTE FUNCTION refuse_membership()`,
		);

		try {
			(await app.post(sameQuery(link, '/api/v1/auth/register'), account)).assertStatus(500);
		} finally {
			await administer(app, 'DROP TRIGGER refuse_membership ON workspace_memberships');
			await administer(app, 'DROP FUNCTION refuse_membership()');
		}

		expect(await workspace.role(email)).toBeUndefined();

		// Revoked between reading the link and joining: the account goes with it.
		await administer(
			app,
			`CREATE FUNCTION revoke_meanwhile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
			AS $$ BEGIN UPDATE workspace_invitations SET expires_at = now(); RETURN NEW; END $$`,
		);
		await administer(
			app,
			`CREATE TRIGGER revoke_meanwhile AFTER INSERT ON users
			FOR EACH ROW EXECUTE FUNCTION revoke_meanwhile()`,
		);

		try {
			(await app.post(sameQuery(link, '/api/v1/auth/register'), account)).assertNotFound();
		} finally {
			await administer(app, 'DROP TRIGGER revoke_meanwhile ON users');
			await administer(app, 'DROP FUNCTION revoke_meanwhile()');
		}

		expect(await workspace.role(email)).toBeUndefined();
		(await app.post(sameQuery(link, '/api/v1/auth/register'), account)).assertStatus(201);
	});

	test('refuses a link that was changed, is over or belongs elsewhere', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const other = await workspaceOf(app, 'other');

		const elsewhere = await other.invite('elsewhere@example.test');

		const expired = await workspace.invite('expired@example.test');

		const revoked = await workspace.invite('revoked@example.test');

		(await workspace.change({ action: 'revoke', email: 'revoked@example.test' })).assertOk();

		const changed = new URL(await workspace.invite('changed@example.test'));

		changed.searchParams.set('expires', String(Number(changed.searchParams.get('expires')) + 1));

		await administer(
			app,
			`UPDATE workspace_invitations SET expires_at = now() - interval '1 minute'
			WHERE email = 'expired@example.test'`,
		);

		// No policy shows an invitation to a connection that names no account, address or link.
		const applicationUrl = String(app.environment.TEST_DATABASE_URL);

		const reader = new SQL({
			...postgresUrlOptions(applicationUrl),
			max: 1,
		});

		try {
			expect(
				await reader.begin(async (tx) => {
					await tx.unsafe(
						"SELECT set_config('app.workspace_id', $1, true), set_config('app.account_identifier', 'another', true)",
						[String(other.id + 1000)],
					);

					const seen = [...(await tx.unsafe('SELECT id FROM workspace_invitations'))];

					// Nothing to end either: a row in reach would be refused, not skipped.
					await tx.unsafe('UPDATE workspace_invitations SET expires_at = now()');

					return seen;
				}),
			).toEqual([]);
		} finally {
			await reader.close();
		}

		// The invited account reads its invitation and can end it, on no terms but its own.
		const invitee = await app.user({ email: 'elsewhere@example.test', workspace: workspace.id });

		const asInvitee = new SQL({ ...postgresUrlOptions(applicationUrl), max: 1 });

		const act = (identifier: string, ...statements: string[]) =>
			asInvitee.begin(async (tx) => {
				await tx.unsafe(
					"SELECT set_config('app.workspace_id', $1, true), set_config('app.account_identifier', $2, true)",
					[String(other.id + 1000), identifier],
				);

				let rows: unknown[] = [];

				for (const statement of statements) {
					rows = [...(await tx.unsafe(statement))];
				}

				return rows;
			});

		const end = 'UPDATE workspace_invitations SET expires_at = now()';

		const join = (role: string) =>
			`INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
			VALUES (${other.id}, ${invitee.id}, '${role}', 'active')`;

		try {
			expect(
				await act('elsewhere@example.test', 'SELECT id FROM workspace_invitations'),
			).toHaveLength(1);

			for (const statements of [
				["UPDATE workspace_invitations SET expires_at = now() + interval '1 day'"],
				[join('admin')],
				[end, join('member')],
			]) {
				await expect(act(String(invitee.id), ...statements)).rejects.toThrow('row-level security');
			}

			await administer(
				app,
				`INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
				VALUES ($1, $2, 'member', 'invited')`,
				[other.id, invitee.id],
			);
			await expect(
				act(
					String(invitee.id),
					"UPDATE workspace_memberships SET role = 'admin', status = 'active'",
				),
			).rejects.toThrow('row-level security');
		} finally {
			await asInvitee.close();
		}

		const links = {
			changed: changed.href,
			elsewhere: elsewhere.replace(other.base, workspace.base),
			expired,
			revoked,
		};

		const seen: Record<string, number[]> = {};

		for (const [kind, link] of Object.entries(links)) {
			const answers = [
				await app.get(link),
				await app.get(sameQuery(link, '/register')),
				await app.post(sameQuery(link, '/register'), form({ ...account, email: 'a@b.test' })),
				await app.post(sameQuery(link, '/api/v1/auth/register'), account),
			];

			seen[kind] = answers.map((response) => response.status);
		}

		const closed = [200, 302, 302, 404];

		expect(seen).toEqual({ changed: closed, elsewhere: closed, expired: closed, revoked: closed });
		expect(given(await app.get(revoked))).toEqual({
			state: 'signed-out',
			workspace: expect.any(String),
		});
		expect(await administer(app, "SELECT id FROM users WHERE name = 'Newcomer'")).toEqual([]);

		// Without a link there is only the sign-up the application offers to anyone.
		(await app.get(`${workspace.base}/register`)).assertStatus(registration ? 200 : 404);

		const stranger = { ...account, email: 'stranger@example.test' };

		(await app.post(`${workspace.base}/register`, form(stranger))).assertStatus(
			registration ? 302 : 404,
		);
		(
			await app.post(`${workspace.base}/api/v1/auth/register`, {
				...stranger,
				email: 'second@example.test',
			})
		).assertStatus(registration ? 201 : 404);
	});

	test('verifies an account of the invited address as it joins', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const email = 'unverified@example.test';

		const link = await workspace.invite(email);

		const unverified = await app.user({ email, password, verified: false });

		const json = `${workspace.base}/api/v1/auth/workspace-invitation`;

		(await app.post(`${workspace.base}/login`, form({ email, password }))).assertStatus(302);

		// Signed in without the link, the address is still to be proven.
		expect(given(await app.get(`${workspace.base}/invitation`)).state).toBe('unverified');
		(await app.post(`${workspace.base}/invitation`, form())).assertForbidden();
		expect((await app.post(json, {})).assertForbidden().json).toMatchObject({
			code: 'email_unverified',
		});

		expect(given(await app.get(link))).toMatchObject({ state: 'invited', email });
		(await app.post(link, form())).assertRedirect('/');

		expect(await workspace.role(email)).toEqual({
			role: 'member',
			status: 'active',
			verified: true,
		});
		expect(unverified.id).toBeGreaterThan(0);
		// A member is told so whatever the link says and whether or not the address is verified.
		await administer(app, 'UPDATE users SET email_verified_at = NULL WHERE id = $1', [
			unverified.id,
		]);
		expect(given(await app.get(`${workspace.base}/invitation`)).state).toBe('member');
		await administer(app, 'UPDATE users SET email_verified_at = now() WHERE id = $1', [
			unverified.id,
		]);

		// With nothing left to accept, the answer stays on the page of this link.
		(await app.post(link, form())).assertRedirect(`/invitation${new URL(link).search}`);

		// Another account is neither verified nor admitted by a link to an address it does not have.
		const next = await workspace.invite('next@example.test');

		const bystander = await app.user({ email: 'bystander@example.test', verified: false });

		expect(given(await app.actingAs(bystander).get(next)).state).toBe('unverified');
		(
			await app.actingAs(bystander).post(sameQuery(next, '/api/v1/auth/workspace-invitation'), {})
		).assertForbidden();
		expect((await workspace.role('bystander@example.test'))?.verified).toBe(false);

		// A link that opens nothing proves nothing and takes nothing away.
		const dead = next.replace('signature=', 'signature=0');

		const invited = await app.user({ email: 'next@example.test', password, verified: false });

		(await app.actingAs(invited).post(dead, form())).assertForbidden();
		await administer(app, 'UPDATE users SET email_verified_at = now() WHERE id = $1', [invited.id]);

		const verified = app.actingAs(invited);

		expect(given(await verified.get(dead)).state).toBe('invited');
		(await verified.post(dead, form())).assertRedirect('/');
		expect((await workspace.role('next@example.test'))?.status).toBe('active');
	});
});

describe('the mail of invitations', () => {
	const app = useApplication({
		app: definition(undefined, { subdomains: true }),
		root,
		environment: { ...environment, APP_URL: 'http://test.local' },
	});

	/** Moves every mail an invitation sent into the past. */
	const later = (minutes: number) =>
		administer(
			app,
			`UPDATE workspace_invitations SET mailed_at = mailed_at - interval '${minutes} minutes'`,
		);

	test('an address is mailed again five minutes after a refused delivery and an hour after an accepted one', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const invite = async () => {
			const answer = await workspace.change({ action: 'invite', email: 'guest@example.test' });

			answer.assertStatus(202);
		};

		const sent = app.mail.sent().length;

		const refused = spyOn(Mailer.prototype, 'send').mockRejectedValueOnce(
			new Error('The mail server refused the message.'),
		);

		try {
			await invite();
			await invite();
			expect(refused).toHaveBeenCalledTimes(1);
			await later(6);
			await invite();
			expect(app.mail.sent()).toHaveLength(sent + 1);
			await later(6);
			await invite();
			expect(app.mail.sent()).toHaveLength(sent + 1);
			await later(55);
			await invite();
			expect(app.mail.sent()).toHaveLength(sent + 2);
		} finally {
			refused.mockRestore();
		}
	});

	test('a workspace mails at most fifty addresses within an hour', async () => {
		const workspace = await workspaceOf(app, 'acme');

		await administer(
			app,
			`INSERT INTO workspace_invitations
				(workspace_id, email_lookup, email, role, created_at, expires_at, mailed_at)
				SELECT $1, 'sent ' || i, 'sent ' || i, 'member', now(), now() + interval '1 day', now()
				FROM generate_series(1, 49) i`,
			[workspace.id],
		);

		const invite = (email: string) => workspace.change({ action: 'invite', email });

		(await invite('fiftieth@example.test')).assertStatus(202);
		(await invite('one-more@example.test')).assertStatus(429);
		// An address that is within its window sends nothing, so it is not counted again.
		(await invite('fiftieth@example.test')).assertStatus(202);
		await later(61);
		(await invite('one-more@example.test')).assertStatus(202);
	});
});

describe('what an earlier invitation and a role allow', () => {
	const app = useApplication({
		app: definition(undefined, { subdomains: true }),
		root,
		environment: { ...environment, APP_URL: 'http://test.local' },
	});

	test('what an owner granted an administrator stays out of the reach of another', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const administrator = async () =>
			app.user({ workspace: workspace.id, role: 'admin', mfa: true });

		const other = await administrator();

		const client = app.actingAs(await administrator());

		const change = (command: Record<string, unknown>) =>
			client.post(`${workspace.base}/api/v1/workspace/memberships`, command);

		await workspace.invite('next-admin@example.test', 'admin');

		(await change({ action: 'revoke', email: 'next-admin@example.test' })).assertNotFound();
		(await change({ action: 'remove', userId: other.id })).assertNotFound();
		expect(await workspace.role(other.email)).toMatchObject({ role: 'admin', status: 'active' });
		(await workspace.change({ action: 'revoke', email: 'next-admin@example.test' })).assertOk();
		(await workspace.change({ action: 'remove', userId: other.id })).assertOk();
	});

	test('open registration gives no membership of the workspace it was made on', async () => {
		const workspace = await workspaceOf(app, 'acme');

		(
			await app.post(`${workspace.base}/api/v1/auth/register`, {
				name: 'Public',
				email: 'public@example.test',
				password,
			})
		).assertStatus(201);
		expect(await workspace.role('public@example.test')).toMatchObject({ role: null });
	});

	test('a removed or suspended member does not come back through an earlier invitation', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const member = await app.user({ workspace: workspace.id });

		const invite = () => workspace.change({ action: 'invite', email: member.email });

		const accept = () =>
			app.actingAs(member).post(`${workspace.base}/api/v1/auth/workspace-invitation`, {});

		// Recorded while the account still belonged.
		(await invite()).assertStatus(202);
		(await workspace.change({ action: 'remove', userId: member.id })).assertOk();
		(await accept()).assertNotFound();
		expect((await workspace.role(member.email))?.role).toBeNull();

		(await invite()).assertStatus(202);
		(await accept()).assertOk();
		(await workspace.change({ action: 'suspend', userId: member.id })).assertOk();
		(await invite()).assertStatus(202);
		(await accept()).assertNotFound();
		expect(await workspace.role(member.email)).toMatchObject({ status: 'suspended' });
	});
});

describe('an invitation to an address that registered first', () => {
	const app = useApplication({
		app: definition(undefined, { subdomains: true }),
		root,
		environment: { ...environment, APP_URL: 'http://test.local' },
	});

	test('says the address is verified once joining has proven it', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const email = 'joined@example.test';

		(
			await app.post(`${workspace.base}/api/v1/auth/register`, { name: 'J', email, password })
		).assertStatus(201);

		const verification = mailed(app, email, /Verify/);

		expect(app.mail.sent().at(-1)?.body).toContain('Sign in to your account first');

		const invitation = await workspace.invite(email);

		(await app.post(`${workspace.base}/login`, form({ email, password }))).assertStatus(302);
		(await app.post(invitation, form())).assertRedirect('/');
		(await app.post(sameQuery(verification, '/api/v1/auth/verify-email'), {})).assertOk();
	});

	test('joins after a password reset, which ends the earlier credentials', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const email = 'bea@example.test';

		const theirs = { name: 'Earlier', email, password };

		(await app.post(`${workspace.base}/api/v1/auth/register`, theirs)).assertStatus(201);

		const verification = mailed(app, email, /Verify/);

		const { token } = (
			await app.post(`${workspace.base}/api/v1/auth/tokens`, { email, password })
		).assertOk().json as { token: string };

		const asEarlier = () =>
			app.visiting('acme').get(`${workspace.base}/api/v1/auth/me`, {
				headers: { authorization: `Bearer ${token}` },
			});

		(await asEarlier()).assertOk();

		const link = await workspace.invite(email);

		// Signed out, neither mail changes anything.
		expect((await app.get(verification)).headers.get('location')).toStartWith('/login?');
		expect(given(await app.get(link))).toMatchObject({ state: 'signed-out', registered: true });
		(await app.get(sameQuery(link, '/register'))).assertRedirect(
			`/invitation${new URL(link).search}`,
		);
		(await app.post(sameQuery(link, '/api/v1/auth/register'), account)).assertStatus(409);
		expect(await workspace.role(email)).toMatchObject({ status: null, verified: false });

		(await app.post(`${workspace.base}/forgot-password`, form({ email }))).assertStatus(302);

		const mine = `${password}-mine`;

		(await app.post(mailed(app, email, /Reset/), form({ password: mine }))).assertRedirect(
			'/login',
		);
		(await asEarlier()).assertUnauthorized();
		expect((await workspace.role(email))?.verified).toBe(true);

		expect(given(await app.get(link))).toMatchObject({ state: 'signed-out' });
		(await app.post(`${workspace.base}/login`, form({ email, password: mine }))).assertRedirect(
			`/invitation${new URL(link).search}`,
		);
		(await app.post(link, form())).assertRedirect('/');

		expect(await workspace.role(email)).toEqual({
			role: 'member',
			status: 'active',
			verified: true,
		});
	});
});

describe('the generated client', () => {
	const declared = definition(undefined, { subdomains: true });

	const app = useApplication({
		app: declared,
		root,
		environment: { ...environment, APP_URL: 'http://test.local' },
	});

	/** The client generated from this application's own API description, sent as this visitor. */
	async function client(visitor: TestCalls, baseUrl: string) {
		const { inventory } = await (
			await buildApplication(declared, { root })
		).inspectRoutes(app.environment);

		const path = join(root, 'client.ts');

		await writeFile(
			path,
			renderTypeScriptSdk(
				generateOpenApiSpec(inventory.filter((route) => !route.path.includes('*'))),
			),
		);

		const { createClient } = await import(path);

		return createClient({
			baseUrl,
			fetch: async (url: string, init: RequestInit) => {
				const options = { headers: Object.fromEntries(new Headers(init.headers)) };

				const answer =
					init.method === 'GET'
						? await visitor.get(url, options)
						: await visitor[init.method === 'PATCH' ? 'patch' : 'post'](url, init.body, options);

				return new Response(answer.text, { status: answer.status, headers: answer.headers });
			},
		}).auth;
	}

	const query = (link: string) => Object.fromEntries(new URL(link).searchParams);

	test('uses every mailed link', async () => {
		const workspace = await workspaceOf(app, 'acme');

		const auth = await client(app, workspace.base);

		const email = 'sdk@example.test';

		const link = await workspace.invite(email);

		expect(
			await auth.register({ name: 'Sdk', email, password }, { query: query(link) }),
		).toMatchObject({ status: 201 });
		expect(await workspace.role(email)).toMatchObject({ role: 'member', verified: true });

		const own = 'sdk-own@example.test';

		expect(await auth.register({ name: 'Own', email: own, password })).toMatchObject({
			status: 201,
		});
		expect(await auth.login({ email: own, password })).toMatchObject({ status: 200 });
		expect(await auth.verifyEmail({ query: query(mailed(app, own, /Verify/)) })).toMatchObject({
			status: 200,
		});

		const unverified = await app.user({
			email: 'sdk-later@example.test',
			password,
			verified: false,
		});

		const invitation = await workspace.invite('sdk-later@example.test');

		expect(unverified.id).toBeGreaterThan(0);
		(await app.post(`${workspace.base}/logout`, form())).assertStatus(302);
		expect(await auth.login({ email: 'sdk-later@example.test', password })).toMatchObject({
			status: 200,
		});
		expect(await auth.workspaceInvitation({ query: query(invitation) })).toMatchObject({
			status: 200,
		});

		expect(await auth.forgotPassword({ email })).toMatchObject({ status: 200 });

		expect(
			await auth.resetPassword(
				{ password: `${password}-new` },
				{ query: query(mailed(app, email, /Reset/)) },
			),
		).toMatchObject({ status: 200 });

		expect(
			await auth.email.update({ email: 'sdk-moved@example.test', current_password: password }),
		).toMatchObject({ status: 200 });
		expect(
			await auth.verifyEmail({
				query: query(mailed(app, 'sdk-moved@example.test', /Verify/)),
			}),
		).toMatchObject({ status: 200 });
	});
});

describe.each([
	['verification', true],
	['no verification', false],
])('a change of address, with %s', (_label, verification) => {
	const app = useApplication({
		app: definition(undefined, { subdomains: true }, true, verification),
		root,
		environment: { ...environment, APP_URL: 'http://test.local' },
	});

	/** A workspace, a member of it and the browsers of one test. */
	async function member(email: string, options: { verified?: boolean; mfa?: boolean } = {}) {
		const workspace = await workspaceOf(app, 'acme');

		const user = await app.user({ email, password, workspace: workspace.id, ...options });

		const url = (path: string) => `${workspace.base}${path}`;

		const signIn = async (address: string, secret = password) =>
			app.visiting(workspace.id).post(url('/api/v1/auth/login'), {
				email: address,
				password: secret,
			});

		const change = (browser: TestCalls, address: string) =>
			browser.patch(url('/api/v1/auth/email'), { email: address, current_password: password });

		const reset = async (address: string, next: string) => {
			const visitor = app.visiting(workspace.id);

			(await visitor.post(url('/forgot-password'), form({ email: address }))).assertStatus(302);

			(await visitor.post(mailed(app, address, /Reset/), form({ password: next }))).assertRedirect(
				'/login',
			);
		};

		const account = async () =>
			(
				await administer<{ email: string; verified: boolean; mfa: boolean }>(
					app,
					`SELECT email, email_verified_at IS NOT NULL AS verified, mfa_enabled AS mfa
					FROM users WHERE id = $1`,
					[user.id],
				)
			)[0];

		return { workspace, user, url, signIn, change, reset, account };
	}

	test.if(verification)('changes nothing until the new address opens its link', async () => {
		const { workspace, user, url, signIn, change, reset, account } =
			await member('old@example.test');

		const own = app.actingAs(user);

		const request = async (address: string) => {
			(await change(own, address)).assertOk();

			return mailed(app, address, /Verify/);
		};

		const first = await request('first@example.test');

		const unchanged = { email: 'old@example.test', verified: true, mfa: false };

		expect(await account()).toEqual(unchanged);
		(await own.get(url('/pages/notes'))).assertOk();
		(await signIn('old@example.test')).assertOk();
		(await signIn('first@example.test')).assertStatus(422);
		expect((await workspace.role('old@example.test'))?.role).toBe('member');

		// Signed out, or signed in as someone else, the link does nothing.
		expect((await app.visiting(workspace.id).get(first)).headers.get('location')).toStartWith(
			'/login?',
		);

		const another = await app.user({ workspace: workspace.id });

		(await app.actingAs(another).get(first)).assertForbidden();
		expect(await account()).toEqual(unchanged);

		const second = await request('second@example.test');

		(await own.get(first)).assertRedirect('/email/verify');
		expect(await account()).toEqual(unchanged);

		await reset('old@example.test', `${password}-reset`);
		(await app.actingAs(user).get(second)).assertRedirect('/email/verify');
		expect(await account()).toEqual(unchanged);

		const again = app.actingAs(user);

		(await change(again, 'third@example.test')).assertStatus(422);
		await administer(app, 'UPDATE users SET password = $2 WHERE id = $1', [
			user.id,
			await hashPassword(password),
		]);

		(await change(again, 'third@example.test')).assertOk();

		const expired = mailed(app, 'third@example.test', /Verify/);

		await administer(
			app,
			"UPDATE auth_one_time_tokens SET expires_at = now() - interval '1 minute'",
		);
		(await again.get(expired)).assertRedirect('/email/verify');
		expect(await account()).toEqual(unchanged);

		(await change(again, 'taken@example.test')).assertOk();

		const taken = mailed(app, 'taken@example.test', /Verify/);

		await app.user({ email: 'taken@example.test' });
		(await again.get(taken)).assertRedirect('/email/verify');
		expect(await account()).toEqual(unchanged);
		(await change(again, 'taken@example.test')).assertStatus(409);
		(await change(again, 'old@example.test')).assertOk();

		(await change(again, 'new@example.test')).assertOk();

		const link = mailed(app, 'new@example.test', /Verify/);

		const elsewhere = app.actingAs(user);

		(await elsewhere.get(url('/pages/notes'))).assertOk();

		const changed = await again.get(link);

		changed.assertRedirect('/login');
		expect(await account()).toEqual({ ...unchanged, email: 'new@example.test' });
		// Every session ends, not this browser's alone.
		(await elsewhere.get(url('/pages/notes'))).assertStatus(302);
		(await again.get(url('/pages/notes'))).assertStatus(302);
		(await signIn('old@example.test')).assertStatus(422);
		(await signIn('new@example.test')).assertOk();
		expect((await workspace.role('new@example.test'))?.role).toBe('member');

		// Asking for the present address again takes a change back.
		await administer(app, 'UPDATE users SET password = $2 WHERE id = $1', [
			user.id,
			await hashPassword(password),
		]);

		const current = app.actingAs(user);

		(await change(current, 'mistaken@example.test')).assertOk();

		const mistaken = mailed(app, 'mistaken@example.test', /Verify/);

		(await change(current, 'new@example.test')).assertOk();
		(await current.get(mistaken)).assertRedirect('/email/verify');
		expect((await account())?.email).toBe('new@example.test');

		// A second click says what is true.
		(await app.actingAs(user).get(link)).assertRedirect('/');
	});

	test.if(verification)(
		'takes the link over JSON, and lets an unverified account correct its address',
		async () => {
			const { user, url, signIn, change, reset, account } = await member('typo@example.test', {
				verified: false,
			});

			const own = app.actingAs(user);

			(await change(own, 'right@example.test')).assertOk();

			const link = mailed(app, 'right@example.test', /Verify/);

			(await own.post(sameQuery(link, '/api/v1/auth/verify-email'), {})).assertOk();
			expect(await account()).toEqual({
				email: 'right@example.test',
				verified: true,
				mfa: false,
			});
			(await own.get(url('/api/v1/auth/me'))).assertUnauthorized();

			// Whoever reads the mistyped mailbox finds no account there.
			const sent = app.mail.sent().length;

			(
				await app
					.visiting('acme')
					.post(url('/forgot-password'), form({ email: 'typo@example.test' }))
			).assertStatus(302);
			(await signIn('typo@example.test')).assertStatus(422);
			await reset('right@example.test', `${password}-mine`);
			expect(app.mail.sent()).toHaveLength(sent + 1);
		},
	);

	test.if(!verification)('applies at once where no address is verified', async () => {
		const { user, url, signIn, change, account } = await member('old@example.test');

		const own = app.actingAs(user);

		const sent = app.mail.sent().length;

		(await change(own, 'old@example.test')).assertOk();
		(await change(own, 'new@example.test')).assertOk();
		expect(app.mail.sent()).toHaveLength(sent);
		// Nobody proved the new address, so it takes no invitation.
		expect(await account()).toMatchObject({ email: 'new@example.test', verified: false });
		(await own.get(url('/api/v1/auth/me'))).assertUnauthorized();
		(await signIn('new@example.test')).assertOk();
	});

	test('keeps an authenticator through a reset and a change of address', async () => {
		const { user, signIn, change, reset, account } = await member('guarded@example.test', {
			mfa: true,
			verified: !verification,
		});

		const challenged = async (address: string, secret: string) => {
			expect((await signIn(address, secret)).assertUnauthorized().json).toMatchObject({
				code: 'mfa_required',
			});
		};

		const next = `${password}-reset`;

		await reset('guarded@example.test', next);
		expect(await account()).toMatchObject({ verified: true, mfa: true });
		await challenged('guarded@example.test', next);

		await administer(app, 'UPDATE users SET password = $2 WHERE id = $1', [
			user.id,
			await hashPassword(password),
		]);

		const own = app.actingAs(user);

		(await change(own, 'moved@example.test')).assertOk();

		if (verification) {
			(await own.get(mailed(app, 'moved@example.test', /Verify/))).assertRedirect('/login');
		}

		expect(await account()).toMatchObject({ email: 'moved@example.test', mfa: true });
		await challenged('moved@example.test', password);
	});
});

describe('account links of an API-only application', () => {
	/** The redirect of docs/auth.md: the mailed link opens a page of the client's own. */
	const toPage = (path: string) => (context: { request: Request }) =>
		Response.redirect(`https://app.example${path}${new URL(context.request.url).search}`);

	const app = useApplication({
		app: defineApplication({
			name: 'workspace-access',
			auth: defineAuth({
				model: User,
				guards: ['api'],
				registration: true,
				emailVerification: true,
			} as never),
			workspaces: { publicHost: async () => 1 },
			routes: {
				api: defineRoutes({
					verifyEmailPage: get('/auth/verify-email', toPage('/verify')),
					resetPasswordPage: get('/auth/reset-password', toPage('/reset')),
				}),
			},
		}),
		root,
		environment,
	});

	test('lead to the client page, whose POST of the same query the framework still takes', async () => {
		const email = 'client@example.test';

		(await app.post('/api/v1/auth/register', { name: 'Own', email, password })).assertStatus(201);

		const verification = mailed(app, email, /Verify/);

		const page = await app.get(verification);

		page.assertStatus(302);
		expect(page.headers.get('location')).toBe(
			`https://app.example/verify${new URL(verification).search}`,
		);

		const [user] = await administer<{ id: number }>(app, 'SELECT id FROM users WHERE email = $1', [
			email,
		]);

		(
			await app
				.actingAs({ id: user?.id ?? 0 })
				.post(sameQuery(verification, '/api/v1/auth/verify-email'), {})
		).assertOk();

		(await app.post('/api/v1/auth/forgot-password', { email })).assertOk();

		// The reset is mailed after the response.
		while (!app.mail.sent().some((sent) => /Reset/.test(sent.subject))) {
			await Bun.sleep(5);
		}

		const reset = mailed(app, email, /Reset/);

		expect((await app.get(reset)).headers.get('location')).toBe(
			`https://app.example/reset${new URL(reset).search}`,
		);
		(
			await app.post(sameQuery(reset, '/api/v1/auth/reset-password'), {
				password: 'Another-Horse-Battery-9!',
			})
		).assertOk();
	});
});

describe('a verification link', () => {
	const app = useApplication({
		app: definition(),
		root,
		environment,
	});

	test('answers two clicks at once alike', async () => {
		const email = 'clicks@example.test';

		(await app.post('/api/v1/auth/register', { name: 'Own', email, password })).assertStatus(201);

		const link = mailed(app, email, /Verify/);

		const [user] = await administer<{ id: number }>(app, 'SELECT id FROM users WHERE email = $1', [
			email,
		]);

		if (!user) {
			throw new Error('Expected the registered account.');
		}

		await whileHeld(
			app,
			'BEFORE DELETE ON auth_one_time_tokens FOR EACH STATEMENT',
			async (held) => {
				const clicks = Promise.all([1, 2].map(() => app.actingAs({ id: user.id }).get(link)));

				await held.waiting(2);
				await held.release();
				expect((await clicks).map((response) => response.headers.get('location'))).toEqual([
					'/',
					'/',
				]);
			},
		);
	});

	test('needs its account signed in', async () => {
		const email = 'owner-of@example.test';

		(await app.post('/api/v1/auth/register', { name: 'Own', email, password })).assertStatus(201);

		const link = mailed(app, email, /Verify/);

		const json = sameQuery(link, '/api/v1/auth/verify-email');

		const verified = async () =>
			(
				await administer<{ verified: boolean }>(
					app,
					'SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE email = $1',
					[email],
				)
			)[0]?.verified;

		(await app.post(json, {})).assertUnauthorized();

		// Signed out, as a mail scanner is, a link changes nothing and leads to sign-in and back.
		const signIn = (await app.get(link)).headers.get('location') ?? '';

		expect(signIn).toStartWith('/login?');
		expect(await verified()).toBe(false);
		(await app.post(signIn, form({ email, password }))).assertRedirect(
			link.slice(new URL(link).origin.length),
		);
		(await app.post('/logout', form())).assertStatus(302);

		const another = await app.user({ password });

		(await app.post('/login', form({ email: another.email, password }))).assertStatus(302);

		const refused = await app.get(link);

		refused.assertForbidden();
		expect(given(refused)).toEqual({ otherAccount: true });
		expect(refused.text).not.toContain(email);
		(await app.post(json, {})).assertForbidden();
		expect(await verified()).toBe(false);

		// Signing out leads to the link, which asks for a sign-in and comes back.
		const path = link.slice(new URL(link).origin.length);

		(await app.post('/logout', form())).assertRedirect(path);
		expect((await app.get(link)).headers.get('location')).toStartWith('/login?');
		(await app.post('/login', form({ email, password }))).assertRedirect(
			link.slice(new URL(link).origin.length),
		);
		(await app.get(link)).assertRedirect('/');
		expect(await verified()).toBe(true);

		// A second click says what is true.
		(await app.get(link)).assertRedirect('/');
		(await app.post(json, {})).assertOk();
	});
});
