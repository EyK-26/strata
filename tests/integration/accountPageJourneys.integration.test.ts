/** The account page, the members page and `services.workspaces.members()`, through HTTP. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SQL } from 'bun';

import { DB } from '#core/database/model';
import { defineModel, encrypted } from '#core/database/modelAuthoring';

import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { defineJob } from '../../src/bootstrap/jobs';
import type { WorkspaceMember } from '../../src/bootstrap/membershipService';
import { createModuleServices } from '../../src/bootstrap/moduleServices';
import { getRouteInventory } from '../../src/bootstrap/routeCompiler';
import { defineRoutes, get, type ModuleServices } from '../../src/bootstrap/routes';
import { useApplication } from '../../src/bootstrap/testing';
import type { TestResponse } from '../../src/bootstrap/testing/response';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { userFields } from '../helpers/accountFlowFixture';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { expectMarked, markedLanguage } from '../helpers/markedLanguage';
import { testDatabase } from '../helpers/testDatabase';

let services: ModuleServices;

/** What a job or a scheduled task read, per run. */
const read: (readonly WorkspaceMember[])[] = [];

const ReadMembers = defineJob({
	name: 'journey.read-members',
	tenantScope: 'database',
	async handle(_payload: Record<string, never>, _context, { workspaces }) {
		read.push(await workspaces.members());
	},
});

/** A users model that encrypts the name, which pages read with SQL too. */
class User extends defineModel({ table: 'users', fields: { ...userFields, name: encrypted() } }) {
	static $fillable = ['name', 'email', 'email_lookup', 'password', 'tenant_id'] as const;
	static $timestamps = false;
}

const application = defineApplication({
	name: 'journey',
	frontend: 'react',
	tenancy: 'rls',
	tenants: { subdomains: true },
	auth: defineAuth({
		model: User,
		guards: ['session', 'api'],
		encryptEmail: true,
		registration: true,
		passkeys: true,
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
					schedule.forEachTenant('23 * * * *', 'directory.read', async () => {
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
	const database = testDatabase('journey');

	const root = mkdtempSync(join(tmpdir(), 'strata-journey-'));

	return {
		root,
		environment: {
			APP_ENV: 'test',
			OTEL_SDK_DISABLED: 'true',
			APP_NAME: '',
			APP_KEY_PREFIX: '',
			SESSION_SECRET: 'journey-session-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'journey-signing-secret-of-sufficient-length',
			TOKEN_HASH_PEPPER: 'journey-token-pepper-of-sufficient-length',
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			...database.urls,
		},
		async create() {
			await mkdir(join(root, 'src/db/migrations'), { recursive: true });
			await mkdir(join(root, 'resources/js/pages/auth'), { recursive: true });
			await symlink(resolve(import.meta.dir, '../../node_modules'), join(root, 'node_modules'));
			await writeFile(join(root, 'src/app.ts'), '');
			await writeFile(join(root, 'resources/js/layout.tsx'), LAYOUT);
			await mkdir(join(root, 'resources/js/pages/errors'), { recursive: true });
			await writeFile(join(root, 'resources/js/pages/errors/error.tsx'), page({}));
			for (const [page, contents] of Object.entries(PAGES)) {
				await writeFile(join(root, `resources/js/pages/auth/${page}.tsx`), contents);
			}

			await writeFile(
				join(root, 'src/db/migrations/0001_framework.ts'),
				`import { createFrameworkSchemaMigration } from ${source('src/core/database/migrations/runner.ts')};
export default createFrameworkSchemaMigration('0001_framework', { rls: true });`,
			);
			await writeFile(
				join(root, 'src/db/migrations/0002_accounts.ts'),
				`import { createAccountSchemaMigration } from ${source('src/bootstrap/auth/accountSchema.ts')};
export default createAccountSchemaMigration('0002_accounts', { rls: true });`,
			);
			await database.create();
		},
		async drop() {
			await database.drop();
			await rm(root, { recursive: true, force: true });
		},
	};
}

const server = new URL(process.env.MIGRATION_DATABASE_URL ?? '');

/** One statement on the application's database, as the server's superuser. */
async function asSuperuser(
	environment: Readonly<Record<string, string | undefined>>,
	text: string,
) {
	const target = new URL(server);

	target.pathname = new URL(environment.TEST_DATABASE_URL ?? '').pathname;

	const sql = new SQL({ ...postgresUrlOptions(target.href), max: 1 });

	try {
		await sql.unsafe(text);
	} finally {
		await sql.close();
	}
}

interface Shown {
	readonly props: {
		readonly name?: string;
		readonly email?: string;
		readonly owner?: boolean;
		readonly members?: readonly WorkspaceMember[];
		readonly invitations?: readonly { readonly id: string }[];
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

		await app.run((db) =>
			db.execute({
				text: 'UPDATE users SET email_verified_at = NULL WHERE id = $1',
				params: [member.id],
			}),
		);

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
		await app.run((db) =>
			db.execute({ text: "UPDATE users SET password = '' WHERE id = $1", params: [member.id] }),
		);

		const answer = await client.post('/api/v1/auth/passkeys', removal(), {
			headers: fromTheApplication(),
		});

		expect([answer.status, JSON.parse(answer.text).code]).toEqual([
			423,
			'password_confirmation_required',
		]);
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

		await app.run((db) =>
			db.execute({
				text: "INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES (app_current_tenant_id(), $1, 'member', 'suspended')",
				params: [guest.id],
			}),
		);

		const expected: WorkspaceMember[] = [
			{
				id: guest.id,
				name: 'Abe Abroad',
				email: 'abe@example.test',
				role: 'member',
				status: 'suspended',
				active: true,
			},
			{
				id: member.id,
				name: 'Mia Member',
				email: 'mia@example.test',
				role: 'member',
				status: 'active',
				active: true,
			},
			{
				id: owner.id,
				name: 'Olga Owner',
				email: 'olga@example.test',
				role: 'owner',
				status: 'active',
				active: true,
			},
		];

		// Owned by a superuser, as after a local migration, only the function's own filter
		// keeps it to one workspace.
		await asSuperuser(
			app.environment,
			`ALTER FUNCTION strata_workspace_members() OWNER TO ${server.username}`,
		);

		(await app.actingAs(member).get('/api/v1/directory')).assertOk().assertExactJson(expected);

		// The same transaction afterwards still reads no account of another host.
		expect(
			await app.run(() =>
				DB.transaction(async () => {
					await services.workspaces.members();

					return User.query().get();
				}),
			),
		).toHaveLength(2);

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
	});

	test('members() runs beside other queries of a request', async () => {
		const { member } = await workspace();

		(await app.actingAs(member).get('/api/v1/directory/beside'))
			.assertOk()
			.assertExactJson([2, 2, 2, 2, 2, 2]);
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
