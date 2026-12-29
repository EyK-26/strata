/** The account page, the members page and `services.workspaces.members()`, through HTTP. */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { SQL } from 'bun';

import { GitHubOAuthProvider } from '#core/auth/oauth/providers';
import { defineModel, encrypted } from '#core/database/modelAuthoring';
import { postgresUrlOptions } from '#core/database/postgresNative';

import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { defineJob } from '../../src/bootstrap/jobs';
import type { WorkspaceMember } from '../../src/bootstrap/membershipService';
import { createModuleServices } from '../../src/bootstrap/moduleServices';
import { getRouteInventory } from '../../src/bootstrap/routeCompiler';
import { defineRoutes, get, type ModuleServices } from '../../src/bootstrap/routes';
import { useApplication } from '../../src/bootstrap/testing';
import type { TestResponse } from '../../src/bootstrap/testing/response';
import { accountApplication, enrol } from '../helpers/accountApplication';
import { userFields } from '../helpers/accountFlowFixture';
import { expectMarked, markedLanguage } from '../helpers/markedLanguage';
import { openAccount } from '../helpers/openAccount';

let services: ModuleServices;

/** What a job or a scheduled task read, per run. */
const read: (readonly WorkspaceMember[])[] = [];

const ReadMembers = defineJob({
	name: 'journey.read-members',
	workspaceScope: 'database',
	async handle(_payload: Record<string, never>, _context, { workspaces }) {
		read.push(await workspaces.members());
	},
});

/** A users model that encrypts the name, which pages read with SQL too. */
class User extends defineModel({ table: 'users', fields: { ...userFields, name: encrypted() } }) {
	static $fillable = ['name', 'email', 'email_lookup', 'password'] as const;
	static $timestamps = false;
}

const application = defineApplication({
	name: 'journey',
	frontend: 'react',
	workspaces: { subdomains: true },
	auth: defineAuth({
		model: User,
		guards: ['session', 'api'],
		encryptEmail: true,
		registration: true,
		passkeys: true,
		github: true,
		workspaceGrants: { owner: [], admin: [], member: [] },
	}),
	register: {
		// Only a request that asks for German reads it.
		languages: [markedLanguage],
		modules: [
			{
				name: 'directory',
				jobs: [ReadMembers],
				schedule(schedule) {
					schedule.forEachWorkspace('23 * * * *', 'directory.read', async () => {
						read.push(await services.workspaces.members());
					});
				},
			},
		],
	},
	routes: {
		api: defineRoutes({
			directory: get('/directory', async () => Response.json(await services.workspaces.members()), {
				auth: 'required',
			}),
			beside: get(
				'/directory/beside',
				async () => {
					const members = () => services.workspaces.members();

					const users = () => User.query().get();

					const [first, firstUsers] = await Promise.all([members(), users()]);

					const [secondUsers, second] = await Promise.all([users(), members()]);

					const twice = await Promise.all([members(), members()]);

					return Response.json(
						[first, firstUsers, secondUsers, second, ...twice].map((rows) => rows.length),
					);
				},
				{ auth: 'required' },
			),
		}),
	},
});

const source = (path: string) => JSON.stringify(resolve(import.meta.dir, '../..', path));

/** Pages that write down what they were given, so a response can be read back. */
function page(forms: Readonly<Record<string, readonly string[]>>): string {
	const calls = Object.entries(forms).map(
		([name, fields]) =>
			`${JSON.stringify(name)}: useForm(${JSON.stringify(name)}, ${JSON.stringify(Object.fromEntries(fields.map((key) => [key, ''])))})`,
	);

	return `import { createElement } from "react";
import { useForm } from ${source('src/bootstrap/react.ts')};
export default function Page(props) {
	const forms = { ${calls.join(', ')} };
	const shown = Object.fromEntries(
		Object.entries(forms).map(([name, form]) => [name, { errors: form.errors, values: form.values }]),
	);
	return createElement("pre", { id: "page" }, JSON.stringify({ props, forms: shown }));
}
`;
}

const PAGES: Readonly<Record<string, string>> = {
	...Object.fromEntries(
		[
			'login',
			'register',
			'forgot-password',
			'reset-password',
			'invitation',
			'verify-email',
			'mfa-challenge',
			'mfa-setup',
			'confirm-password',
		].map((name) => [name, page({})]),
	),
	account: page({
		'auth.changeName': ['name'],
		'auth.changeEmail': ['email', 'current_password'],
		'auth.changePassword': ['current_password', 'password'],
	}),
	members: page({ 'auth.members': ['email', 'role'] }),
};

const LAYOUT = `import { createElement } from "react";
export default function Layout({ children, currentUser, flash, title }) {
	return createElement("html", null, createElement("body", null,
		createElement("pre", { id: "layout" }, JSON.stringify({ currentUser, flash, title })), children));
}
`;

/** The application on disk and its database. */
function fixture() {
	const directory = accountApplication('journey', {
		rls: true,
		environment: {
			GITHUB_CLIENT_ID: 'journey-client',
			GITHUB_CLIENT_SECRET: 'journey-client-secret',
		},
	});

	const { root } = directory;

	return {
		...directory,
		async create() {
			await directory.create();
			await mkdir(join(root, 'resources/js/pages/auth'), { recursive: true });
			await symlink(resolve(import.meta.dir, '../../node_modules'), join(root, 'node_modules'));
			await writeFile(join(root, 'resources/js/layout.tsx'), LAYOUT);
			await mkdir(join(root, 'resources/js/pages/errors'), { recursive: true });
			await writeFile(join(root, 'resources/js/pages/errors/error.tsx'), page({}));
			for (const [page, contents] of Object.entries(PAGES)) {
				await writeFile(join(root, `resources/js/pages/auth/${page}.tsx`), contents);
			}
		},
	};
}

interface Shown {
	readonly props: {
		readonly name?: string;
		readonly email?: string;
		readonly owner?: boolean;
		readonly members?: readonly WorkspaceMember[];
		readonly invitations?: readonly { readonly id: string }[];
		readonly passwordless?: boolean;
		readonly providers?: readonly { readonly href: string }[];
		readonly moreMembers?: string | null;
		readonly moreInvitations?: string | null;
	};
	readonly forms: Record<
		string,
		{ errors: Record<string, string>; values: Record<string, string> }
	>;
}

function written(response: TestResponse, id: 'page' | 'layout'): unknown {
	const found = response.text.match(new RegExp(`<pre id="${id}">(.*?)</pre>`, 's'))?.[1];

	if (found === undefined) {
		throw new Error(`No ${id} in ${response.status}: ${response.text.slice(0, 500)}`);
	}

	return JSON.parse(
		found
			.replaceAll('&quot;', '"')
			.replaceAll('&#x27;', "'")
			.replaceAll('&lt;', '<')
			.replaceAll('&gt;', '>')
			.replaceAll('&amp;', '&'),
	);
}

const shown = (response: TestResponse) => written(response, 'page') as Shown;

const layout = (response: TestResponse) =>
	written(response, 'layout') as {
		currentUser: { name: string; abilities: string[] } | null;
		flash: { message: string } | null;
	};

describe('account and members pages', () => {
	const database = fixture();

	beforeAll(database.create);

	const app = useApplication({
		app: application,
		root: database.root,
		environment: database.environment,
	});

	afterAll(database.drop);

	beforeEach(() => {
		services = createModuleServices(app.app.context.dependencies);
	});

	const form = (fields: Record<string, string | number>) =>
		new URLSearchParams(
			Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, String(value)])),
		);

	async function workspace() {
		const owner = await app.user({ role: 'owner', name: 'Olga Owner', email: 'olga@example.test' });

		const member = await app.user({ name: 'Mia Member', email: 'mia@example.test' });

		return { owner, member };
	}

	test('a German visitor reads the pages and the mails in German', async () => {
		const { owner, member } = await workspace();

		const german = { headers: { 'accept-language': 'de-AT' } };

		const page = (await app.actingAs(owner).get('/members', german)).assertOk();

		expectMarked((layout(page) as { title?: string }).title);

		await app
			.actingAs(owner)
			.post(
				'/members',
				form({ action: 'invite', email: 'gast@example.test', role: 'member' }),
				german,
			);
		app.mail.assertSent(
			(mail) =>
				mail.subject === '[[You have been invited to a workspace]]' &&
				mail.body.includes('[[Open this page within 7 days to accept the invitation.]]'),
		);

		(await app.post('/forgot-password', form({ email: member.email }), german)).assertRedirect(
			'/forgot-password',
		);

		// The mail leaves after the response; the test's timeout bounds the wait.
		const reset = () => app.mail.sent().find((mail) => mail.to === member.email);

		while (!reset()) {
			await Bun.sleep(5);
		}

		expect(reset()?.subject).toBe('[[Reset your password]]');
		expect(reset()?.body).toStartWith('[[Reset your password]]\n\n');
	});

	test('the account page shows the account and saves a name', async () => {
		const { owner, member } = await workspace();

		const client = app.actingAs(member);

		const first = (await client.get('/account')).assertOk();

		expect(shown(first).props).toMatchObject({
			name: 'Mia Member',
			email: 'mia@example.test',
			hasPassword: true,
			mfa: true,
		});
		expect(layout(first).currentUser?.name).toBe('Mia Member');
		expect(layout(first).currentUser?.abilities).not.toContain('workspace:manage');
		expect(
			layout((await app.actingAs(owner).get('/account')).assertOk()).currentUser,
		).toMatchObject({ abilities: expect.arrayContaining(['workspace:manage']) });

		(await client.post('/account', form({ name: 'Mia Renamed' }))).assertRedirect('/account');

		const saved = (await client.get('/account')).assertOk();

		expect(shown(saved).props.name).toBe('Mia Renamed');
		expect(layout(saved).flash?.message).toBe('Your name is saved.');

		const blank = await client.post('/account', form({ name: '' }));

		blank.assertStatus(422);
		expect(shown(blank).forms['auth.changeName']?.errors.name).toBeDefined();
		expect(shown(blank).forms['auth.changeEmail']?.errors).toEqual({});

		(await client.patch('/api/v1/auth/name', { name: 'Mia Json' })).assertOk().assertJson({
			ok: true,
		});
		expect(shown(await client.get('/account')).props.name).toBe('Mia Json');
		(await client.patch('/api/v1/auth/name', { name: '' })).assertInvalid('name');
		(await app.patch('/api/v1/auth/name', { name: 'Nobody' })).assertUnauthorized();
	});

	test('the page of an unknown address shows who is signed in', async () => {
		const { member } = await workspace();

		const missing = await app
			.actingAs(member)
			.get('/nowhere', { headers: { accept: 'text/html' } });

		missing.assertStatus(404);
		expect(layout(missing).currentUser?.name).toBe('Mia Member');
	});

	test('a new address is confirmed first, and refusals are on their fields', async () => {
		const { member } = await workspace();

		const client = app.actingAs(member);

		const change = (email: string, current: string) =>
			client.post('/account/email', form({ email, current_password: current }));

		const wrong = await change('new@example.test', 'not the password');

		wrong.assertStatus(422);
		expect(shown(wrong).forms['auth.changeEmail']).toMatchObject({
			errors: { current_password: 'That password is not correct.' },
			values: { email: 'new@example.test' },
		});

		// The refused form left its own path in the address bar.
		(await client.get('/account/email')).assertRedirect('/account');

		(await app.get('/account/email')).assertRedirect('/login?redirect=%2Faccount%2Femail');

		const signedIn = await app.post(
			'/login?redirect=%2Faccount%2Femail',
			form({ email: member.email, password: member.password }),
		);

		signedIn.assertRedirect('/account/email');

		const taken = await change('olga@example.test', member.password);

		taken.assertStatus(422);
		expect(shown(taken).forms['auth.changeEmail']?.errors).toEqual({
			email: 'The address is already in use.',
		});

		const malformed = await change('nonsense', member.password);

		malformed.assertStatus(422);
		expect(shown(malformed).forms['auth.changeEmail']?.errors.email).toBeDefined();

		app.mail.assertNothingSent();

		(await change('new@example.test', member.password)).assertRedirect('/account');

		const pending = (await client.get('/account')).assertOk();

		expect(layout(pending).flash?.message).toContain('We mailed a link to new@example.test.');
		expect(shown(pending).props.email).toBe('mia@example.test');
		app.mail.assertSent((mail) => mail.to === 'new@example.test');
	});

	test('asking again for a present, unverified address says the link was sent again', async () => {
		const { member } = await workspace();

		await app.run(async (db) => {
			await openAccount(db, member.id);
			await db.execute({
				text: 'UPDATE users SET email_verified_at = NULL WHERE id = $1',
				params: [member.id],
			});
		});

		const client = app.actingAs(member);

		(
			await client.post(
				'/account/email',
				form({ email: 'Mia@example.test', current_password: member.password }),
			)
		).assertRedirect('/account');
		expect(layout((await client.get('/account')).assertOk()).flash?.message).toBe(
			'We mailed the link to mia@example.test again. Open it to confirm the address.',
		);
		app.mail.assertSent((mail) => mail.to === 'mia@example.test');
	});

	test('a new password signs the account out, and a wrong one changes nothing', async () => {
		const { member } = await workspace();

		const client = app.actingAs(member);

		const change = (current: string, next: string) =>
			client.post('/account/password', form({ current_password: current, password: next }));

		const wrong = await change('not the password', 'Another-long-password-1');

		wrong.assertStatus(422);
		expect(shown(wrong).forms['auth.changePassword']?.errors.current_password).toBeDefined();
		(await client.get('/account/password')).assertRedirect('/account');

		const weak = await change(member.password, 'short');

		weak.assertStatus(422);
		expect(shown(weak).forms['auth.changePassword']?.errors.password).toBeDefined();

		(await change(member.password, 'Another-long-password-1')).assertRedirect('/login');
		expect(layout((await client.get('/login')).assertOk()).flash?.message).toBe(
			'Your password is changed. Sign in with it.',
		);
		(await client.get('/account')).assertRedirect();
	});

	test('every route that needs a fresh password asks for it the same way', async () => {
		const { member } = await workspace();

		const client = app.actingAs(member);

		const declared = getRouteInventory(app.app.routes)
			.filter(({ record, method }) => record?.passwordConfirm && method !== 'HEAD')
			.map(({ method, path }) => `${method} ${path}`);

		expect(declared.sort()).toEqual([
			'GET /account/mfa',
			'GET /api/v1/auth/mfa',
			'POST /account/mfa',
			'POST /api/v1/auth/mfa',
		]);

		// These two ask inside their flow instead of at the route.
		const bodies: Readonly<Record<string, Readonly<Record<string, string>>>> = {
			'POST /api/v1/auth/mfa': { setupToken: 'token', code: '123456' },
			'POST /api/v1/auth/mfa/management': { action: 'regenerate', code: '123456' },
			'POST /api/v1/auth/credentials': {},
			'POST /account/mfa': { setupToken: 'token', code: '123456' },
		};

		for (const route of new Set([...declared, ...Object.keys(bodies)])) {
			const [method, path = ''] = route.split(' ');

			const headers = { accept: 'application/json' };

			const answer =
				method === 'GET'
					? await client.get(path, { headers })
					: await client.post(path, bodies[route], { headers });

			expect([route, answer.status, JSON.parse(answer.text).code]).toEqual([
				route,
				423,
				'password_confirmation_required',
			]);
		}

		// A page that is navigated to leads to the confirmation page.
		(await client.get('/account/mfa')).assertRedirect(
			'/confirm-password?redirect=%2Faccount%2Fmfa',
		);

		// An account without a password can only prove itself to passkeys by confirming.
		await app.run(async (db) => {
			await openAccount(db, member.id);
			await db.execute({
				text: "UPDATE users SET password = '' WHERE id = $1",
				params: [member.id],
			});
		});

		const answer = await client.post('/api/v1/auth/passkeys', removal(), {
			headers: fromTheApplication(),
		});

		expect([answer.status, JSON.parse(answer.text).code]).toEqual([
			423,
			'password_confirmation_required',
		]);
	});

	test('an account without a password confirms by signing in with its provider again', async () => {
		const { member } = await workspace();

		const client = app.actingAs(member);

		await app.run(async (db) => {
			await openAccount(db, member.id);
			await db.execute({
				text: "UPDATE users SET password = '' WHERE id = $1",
				params: [member.id],
			});
		});

		(await client.get('/account/mfa')).assertRedirect(
			'/confirm-password?redirect=%2Faccount%2Fmfa',
		);

		const asked = shown((await client.get('/confirm-password')).assertOk()).props;

		expect(asked.passwordless).toBe(true);
		expect(asked.providers?.map(({ href }) => href)).toEqual(['/auth/github']);

		const exchange = spyOn(GitHubOAuthProvider.prototype, 'exchangeCode').mockResolvedValue({
			providerUserId: '1',
			email: member.email,
			name: 'Mia Member',
		});

		try {
			const started = await client.get('/auth/github');

			started.assertStatus(302);

			const location = new URL(started.headers.get('location') ?? '');

			expect(location.origin).toBe('https://github.com');

			const state = location.searchParams.get('state');

			(await client.get(`/auth/github/callback?code=ok&state=${state}`)).assertStatus(302);
		} finally {
			exchange.mockRestore();
		}

		(await client.get('/account/mfa')).assertOk();
	});

	const removal = (password?: string) => ({ action: 'remove', id: 'device', password });

	const fromTheApplication = () => ({
		accept: 'application/json',
		origin: new URL(app.environment.APP_URL ?? 'http://test.local').origin,
	});

	test('passkeys answer a wrong password as every other route does', async () => {
		const { member } = await workspace();

		const answer = await app.actingAs(member).post('/api/v1/auth/passkeys', removal('nope nope'), {
			headers: fromTheApplication(),
		});

		expect([answer.status, JSON.parse(answer.text)]).toMatchObject([
			422,
			{ code: 'invalid_credentials', details: { password: [expect.any(String)] } },
		]);
	});

	test('members() lists this workspace alone, whichever host an account registered on', async () => {
		const { owner, member } = await workspace();

		const other = await app.workspace('other');

		const guest = await app.user({
			workspace: other.id,
			name: 'Abe Abroad',
			email: 'abe@example.test',
		});

		const stranger = await app.user({ workspace: other.id, name: 'Sam Stranger' });

		await app.run((db) => enrol(db, guest.id, 'suspended'));

		const listed = (
			{ id }: { readonly id: number },
			name: string,
			role: WorkspaceMember['role'],
			status: WorkspaceMember['status'] = 'active',
		): WorkspaceMember => ({
			id,
			name,
			email: `${name.split(' ')[0]?.toLowerCase()}@example.test`,
			role,
			status,
			active: true,
		});

		const expected = [
			listed(owner, 'Olga Owner', 'owner'),
			listed(member, 'Mia Member', 'member'),
			listed(guest, 'Abe Abroad', 'member', 'suspended'),
		];

		(await app.actingAs(member).get('/api/v1/directory')).assertOk().assertExactJson(expected);

		const elsewhere = (await app.actingAs(stranger).get('/api/v1/directory')).assertOk()
			.json as WorkspaceMember[];

		expect(elsewhere.map((entry) => entry.name)).toEqual(['Abe Abroad', 'Sam Stranger']);

		read.length = 0;
		await app.run(() => services.queue.dispatch(new ReadMembers(), {}));
		await app.run(() => services.queue.dispatch(new ReadMembers(), {}), { workspace: other.id });
		expect(read[0]).toEqual(expected);
		expect(read[1]?.map((entry) => entry.id).sort()).toEqual([guest.id, stranger.id].sort());

		read.length = 0;
		expect(await app.schedule.run(new Date('2026-05-04T10:23:00Z'))).toBe(1);
		expect(read).toContainEqual(expected);
		expect(read).toHaveLength(2);

		await expect(services.workspaces.members()).rejects.toThrow('needs a workspace to run in');
		await expect(services.workspaces.member(owner.id)).rejects.toThrow('needs a workspace');
		await app.run(async () => {
			const { workspaces } = services;

			expect(await workspaces.member(guest.id)).toEqual(expected[2] ?? null);
			for (const id of [stranger.id, 0, 1.5, 2 ** 31]) {
				expect(await workspaces.member(id)).toBeNull();
			}

			expect(await workspaces.members({ limit: 2 })).toEqual(expected.slice(0, 2));
			expect(await workspaces.members({ after: member.id, limit: 2 })).toEqual(expected.slice(2));
			expect(await workspaces.members({ after: Number.MAX_SAFE_INTEGER })).toEqual([]);

			for (const page of [{ limit: 0 }, { limit: 1_001 }, { limit: 1.5 }, { after: -1 }]) {
				await expect(workspaces.members(page)).rejects.toThrow(RangeError);
			}
		});
	});

	test('members and invitations are listed a hundred to a page', async () => {
		const { owner } = await workspace();

		const operations = new SQL({
			...postgresUrlOptions(String(app.environment.TEST_OPERATIONS_DATABASE_URL)),
			max: 1,
		});

		try {
			await operations.unsafe(`
				WITH added AS (
					INSERT INTO users (name, email, email_lookup, password)
						SELECT n, n, n, '' FROM (SELECT 'account ' || i AS n FROM generate_series(1, 198) i) RETURNING id
				) INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
					SELECT 1, id, 'member', 'active' FROM added;
				INSERT INTO workspace_invitations (workspace_id, email, email_lookup, role, created_at, expires_at)
					SELECT 1, 'invited ' || i, 'invited ' || i, 'member', now() - (i / 40) * interval '1 hour', now() + interval '1 day'
					FROM generate_series(1, 101) i;
				INSERT INTO workspace_invitations (workspace_id, email, email_lookup, role, created_at, expires_at)
					VALUES (1, 'ended', 'ended', 'member', now(), now())`);

			const inOrder = async (from: string) =>
				(await operations.unsafe<{ id: string }[]>(from)).map(({ id }) => id);

			const client = app.actingAs(owner);

			const page = async (path: string) => shown((await client.get(path)).assertOk()).props;

			/** The pages of one list, by following its link. */
			const pages = async (list: 'members' | 'invitations', more: keyof Shown['props']) => {
				const found: (string | number)[][] = [];

				for (let path: string | null = '/members'; path !== null;) {
					const props: Shown['props'] = await page(path);

					found.push((props[list] ?? []).map(({ id }) => id));
					path = props[more] === null ? null : String(props[more]);
				}

				return found;
			};

			const members = await pages('members', 'moreMembers');

			expect(members.map(({ length }) => length)).toEqual([100, 100]);
			expect(members.flat().map(String)).toEqual(
				await inOrder('SELECT user_id::text AS id FROM workspace_memberships ORDER BY user_id'),
			);

			const invited = await inOrder(
				'SELECT id FROM workspace_invitations WHERE expires_at > now() ORDER BY id',
			);

			const invitations = await pages('invitations', 'moreInvitations');

			expect(invitations.map(({ length }) => length)).toEqual([100, 1]);
			expect(invitations.flat()).toEqual(invited);

			// The second page still says that its reader owns the workspace.
			const second = `/members?membersAfter=${members[0]?.at(-1)}`;

			expect(await page(second)).toMatchObject({ owner: true });

			// A change made there leads back to it, and one made from another page to the first.
			const change = (action: string) =>
				client.post('/members', form({ action, userId: Number(members[1]?.[0]) }));

			(await change('suspend')).assertRedirect(second);
			await client.get('/account');
			(await change('resume')).assertRedirect('/members');

			const json = async (query: string) =>
				(await client.get(`/api/v1/workspace/invitations${query}`)).assertOk().json as {
					invitations: { id: string }[];
					next: string | null;
				};

			const first = await json('');

			expect(first.next).toBe(invited[99] ?? '');
			expect(await json(`?after=${first.next}`)).toMatchObject({
				invitations: [{ id: invited[100] }],
				next: null,
			});
			// Inviting the last one again keeps its place, and one that is gone leaves nothing out.
			for (const change of [
				'UPDATE workspace_invitations SET created_at = clock_timestamp() WHERE id = $1',
				'DELETE FROM workspace_invitations WHERE id = $1',
			]) {
				await operations.unsafe(change, [first.next]);
				expect(await json(`?after=${first.next}`)).toMatchObject({
					invitations: [{ id: invited[100] }],
					next: null,
				});
			}

			for (const path of [
				'/members?membersAfter=x',
				'/members?membersAfter=0',
				'/members?invitationsAfter=1',
				'/api/v1/workspace/invitations?after=',
			]) {
				(await client.get(path)).assertStatus(400);
			}
		} finally {
			await operations.close();
		}
	});

	test('members() runs beside other queries of a request', async () => {
		const { member } = await workspace();

		(await app.actingAs(member).get('/api/v1/directory/beside'))
			.assertOk()
			.assertExactJson([2, 2, 2, 2, 2, 2]);
	});

	test('an invitation whose address cannot be read is listed without it and revoked by its id', async () => {
		const { owner } = await workspace();

		const other = await app.workspace('other');

		const operations = new SQL({
			...postgresUrlOptions(String(app.environment.TEST_OPERATIONS_DATABASE_URL)),
			max: 1,
		});

		try {
			const stored = async (workspaceId: number) => {
				const [row] = await operations.unsafe<{ id: string }[]>(
					`INSERT INTO workspace_invitations
						(workspace_id, email, email_lookup, role, created_at, expires_at)
						VALUES ($1, 'unreadable', 'unreadable', 'member', now(), now() + interval '1 day')
						RETURNING id`,
					[workspaceId],
				);

				return row?.id ?? '';
			};

			const own = await stored(1);

			const theirs = await stored(other.id);

			const client = app.actingAs(owner);

			const listed = async () =>
				(
					(await client.get('/api/v1/workspace/invitations')).assertOk().json as {
						invitations: { id: string; email: string | null }[];
					}
				).invitations;

			expect(await listed()).toMatchObject([{ id: own, email: null }]);

			const revoke = (invitationId: string) =>
				client.post('/members', form({ action: 'revoke', invitationId }));

			(await revoke(theirs)).assertNotFound();
			(await revoke(own)).assertRedirect('/members');
			expect(await listed()).toEqual([]);
		} finally {
			await operations.close();
		}
	});

	test('an owner invites, changes, suspends, resumes and removes on the members page', async () => {
		const { owner, member } = await workspace();

		const client = app.actingAs(owner);

		const post = (fields: Record<string, string | number>) => client.post('/members', form(fields));

		const members = async () => shown((await client.get('/members')).assertOk()).props;

		expect(await members()).toMatchObject({ viewerId: owner.id, owner: true, invitations: [] });

		(await post({ action: 'invite', email: 'new@example.test', role: 'member' })).assertRedirect(
			'/members',
		);
		app.mail.assertSent((mail) => mail.to === 'new@example.test');

		const invited = await members();

		expect(invited.invitations).toMatchObject([{ email: 'new@example.test', role: 'member' }]);
		(
			await post({ action: 'revoke', invitationId: invited.invitations?.[0]?.id ?? '' })
		).assertRedirect('/members');
		expect((await members()).invitations).toEqual([]);

		const gone = await post({ action: 'revoke', invitationId: invited.invitations?.[0]?.id ?? '' });

		gone.assertNotFound();

		const invalid = await post({ action: 'invite', email: 'nonsense', role: 'member' });

		invalid.assertStatus(422);
		expect(shown(invalid).forms['auth.members']).toMatchObject({
			errors: { email: expect.any(String) },
			values: { email: 'nonsense', role: 'member' },
		});

		const state = async () =>
			(await members()).members?.find((entry: WorkspaceMember) => entry.id === member.id);

		(await post({ action: 'role', userId: member.id, role: 'admin' })).assertRedirect('/members');
		expect(await state()).toMatchObject({ role: 'admin', status: 'active' });
		(await post({ action: 'role', userId: member.id, role: 'member' })).assertRedirect('/members');
		(await post({ action: 'suspend', userId: member.id })).assertRedirect('/members');
		expect(layout((await client.get('/members')).assertOk()).flash?.message).toBe(
			'Member suspended.',
		);
		expect(await state()).toMatchObject({ status: 'suspended' });
		(await post({ action: 'resume', userId: member.id })).assertRedirect('/members');
		expect(await state()).toMatchObject({ status: 'active' });
		(await post({ action: 'remove', userId: member.id })).assertRedirect('/members');
		expect(await state()).toBeUndefined();

		const lastOwner = await post({ action: 'remove', userId: owner.id });

		lastOwner.assertStatus(403);
		expect(shown(lastOwner).forms['auth.members']?.errors.form).toBe(
			'Workspace change is not permitted.',
		);
	});

	test('the members page is for owners and administrators, within their rights', async () => {
		const { owner, member } = await workspace();

		const admin = await app.user({ role: 'admin', name: 'Ada Admin' });

		(await app.get('/members')).assertRedirect();
		(await app.actingAs(member).get('/members')).assertForbidden();
		(
			await app.actingAs(member).post('/members', form({ action: 'remove', userId: owner.id }))
		).assertForbidden();

		const other = await app.workspace('other');

		const stranger = await app.user({ workspace: other.id, role: 'owner' });

		const outsider = app.actingAs(stranger);

		const headers = { host: new URL(app.environment.APP_URL ?? '').host };

		// The host is this workspace's: the account reads its own page there.
		(await outsider.get('/account', { headers })).assertOk();
		(await outsider.get('/members', { headers })).assertForbidden();

		const client = app.actingAs(admin);

		expect(shown((await client.get('/members')).assertOk()).props.owner).toBe(false);

		// What an administrator may never do is refused; an owner is no one they can change.
		for (const [status, fields] of [
			[404, { action: 'remove', userId: owner.id }],
			[404, { action: 'suspend', userId: owner.id }],
			[403, { action: 'role', userId: member.id, role: 'admin' }],
			[403, { action: 'invite', email: 'boss@example.test', role: 'admin' }],
		] as const) {
			const refused = await client.post('/members', form(fields));

			refused.assertStatus(status);
			expect(shown(refused).forms['auth.members']?.errors.form).toBeDefined();
		}

		await app.assertDatabaseHas('workspace_memberships', { user_id: owner.id, role: 'owner' });
		await app.assertDatabaseCount('workspace_invitations', 0);
	});
});
