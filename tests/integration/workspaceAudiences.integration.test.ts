import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Who a request is on a workspace's host, over a real server with row-level security: each kind
 * of visitor against each `auth` a route can declare.
 */
import { SQL } from 'bun';

import type { AuthUser } from '#core/auth/authContext';
import { isWorkspaceAdmin } from '#core/auth/membershipContext';
import { Policy } from '#core/auth/policy';
import { defineModel, field } from '#core/database/modelAuthoring';
import { rule } from '#core/validation/rules';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import type { ModuleServices } from '../../src/bootstrap/contracts';
import {
	type Context,
	defineRoutes,
	get,
	group,
	post as postRoute,
	redirect,
	resource,
	view,
} from '../../src/bootstrap/routes';
import { WebFormRequest } from '../../src/core/http/webFormRequest';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../src/core/workspace/postgresAppRole';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { ACCOUNT_PAGE_FILES, pageRoot } from '../helpers/pageRoot';
import { withPostgresProvisioningFixture } from '../helpers/postgresProvisioningFixture';

class User extends defineModel({
	table: 'users',
	fields: {
		id: field.number(),
		name: field.string(),
		email: field.string(),
		email_lookup: field.string(),
		password: field.string(),
		is_admin: field.boolean(),
		is_active: field.boolean(),
		auth_version: field.number(),
		mfa_secret: field.nullable(field.string()),
		mfa_enabled: field.boolean(),
		mfa_recovery_codes: field.nullable(field.string()),
		mfa_last_totp_step: field.nullable(field.string()),
		session_valid_after: field.nullable(field.timestamp()),
		email_verified_at: field.nullable(field.timestamp()),
		created_at: field.timestamp(),
		updated_at: field.timestamp(),
	},
}) {
	static $fillable = ['name'] as const;
}

class Project extends defineModel({
	table: 'projects',
	fields: { id: field.number(), name: field.string() },
}) {
	static $timestamps = false;
}

class Task extends defineModel({
	table: 'tasks',
	fields: { id: field.number(), project_id: field.number() },
}) {
	static $timestamps = false;
}

class TaskPolicy extends Policy {
	override viewAny() {
		return true;
	}
}

class Comment extends WebFormRequest.rules({ body: [rule.required(), rule.string()] }) {}

class ProjectPolicy extends Policy {
	override viewAny() {
		return true;
	}
	override view(user: AuthUser | null) {
		return isWorkspaceAdmin(user);
	}
	admins(user: AuthUser | null) {
		return isWorkspaceAdmin(user);
	}
	/** A policy that asks for a role. */
	members(user: { role?: string } | null) {
		return user?.role === 'member';
	}
}

const answer = async ({ visitor, workspace }: Context) => ({
	who: visitor ? (visitor.name ?? 'unnamed') : null,
	role: visitor?.role ?? null,
	abilities: Boolean(visitor?.abilities?.length),
	admin: isWorkspaceAdmin(visitor),
	workspace: workspace.id,
	projects: (await Project.query().get()).map((project) => project.get('name')),
});

class WorkspaceController {
	constructor(private readonly services: ModuleServices) {}

	async store(context: Context) {
		const { slug } = (await context.request.json()) as { slug: string };

		const created = await this.services.workspaces.create({ slug });

		// The request is still in the workspace it came to.
		return { ...created, projects: (await Project.query().get()).map((p) => p.get('name')) };
	}
}

class TaskController {
	index(context: Context) {
		return answer(context);
	}

	show(context: Context) {
		return answer(context);
	}
}

class ProjectController {
	index(context: Context) {
		return answer(context);
	}
}

const api = defineRoutes({
	create: postRoute('/workspaces', [WorkspaceController, 'store'], { auth: 'account' }),
	open: get('/open', answer),
	openToken: get('/open-token', answer, { token: 'identity' }),
	account: get('/account', answer, { auth: 'account' }),
	accountToken: get('/account-token', answer, { auth: 'account', token: 'identity' }),
	member: get('/member', answer, { auth: 'required', tokenAbility: 'projects:list' }),
	verified: get('/verified', answer, { auth: 'verified', tokenAbility: 'projects:list' }),
	guestOnly: get('/guest-only', answer, { auth: 'guest' }),
	cachedOpen: get('/cached-open', answer, { cache: {} }),
	cachedAccount: get('/cached-account', answer, { auth: 'account', cache: {} }),
	policed: get('/policed', answer, {
		auth: 'account',
		policy: { resource: 'projects', action: 'members' },
	}),
	admins: get('/admins', answer, {
		auth: 'required',
		policy: { resource: 'projects', action: 'admins' },
	}),
	record: get('/records/:id', answer, {
		auth: 'required',
		model: Project,
		policy: { resource: 'projects', action: 'view' },
	}),
	asked: get('/asked/:id', async (context) => {
		await context.authorize('projects', 'view');

		return answer(context);
	}),
	tasks: resource('/projects/:project/tasks', TaskController, {
		model: Task,
		parent: Project,
		only: ['index', 'show'],
	}),
	records: resource('/projects', ProjectController, {
		model: Project,
		auth: 'account',
		only: ['index'],
	}),
	grouped: group({ auth: 'account', prefix: '/grouped' }, { one: get('/one', answer) }),
});

const password = 'Correct-Horse-Battery-9!';

const guestAnswer = (workspace: number, projects: string[]) => ({
	who: null,
	role: null,
	abilities: false,
	admin: false,
	workspace,
	projects,
});

const asGuest = guestAnswer(1, ['mine']);

const asMember = { ...asGuest, who: 'ada', role: 'member', abilities: true };

const asAccount = (who: string) => ({ ...asGuest, who });

const withheld = {
	code: 'ability_withheld',
	error:
		'Using the rights of your role in this workspace may need multi-factor authentication and a verified email address.',
};

type Fixture = Parameters<Parameters<typeof withPostgresProvisioningFixture>[0]>[0];

/** The application booted over the fixture's database, and how its visitors reach it. */
function visit(
	fixture: Fixture,
	environment: Record<string, string> & { APP_DATABASE_URL: string },
	app: ReturnType<typeof composeApplication>,
	url: URL,
) {
	const call = (path: string, headers: Record<string, string> = {}, init?: RequestInit) =>
		fetch(new URL(path, url), {
			redirect: 'manual',
			...init,
			headers: { host: 'localhost', ...headers },
		});

	const post = async (host: string, path: string, body: unknown) => {
		const csrf = await call('/api/v1/auth/csrf', { host });

		const { token } = (await csrf.json()) as { token: string };

		const jar = csrf.headers.getSetCookie().map((value) => value.split(';')[0]);

		const response = await call(
			path,
			{
				host,
				origin: `http://${host}`,
				cookie: jar.join('; '),
				'x-csrf-token': token,
				'content-type': 'application/json',
				accept: 'application/json',
			},
			{ method: 'POST', body: JSON.stringify(body) },
		);

		return { response, jar };
	};

	const account = async (name: string, host = 'localhost') => {
		const email = `${name}@example.test`;

		const created = await post(host, '/api/v1/auth/register', { name, email, password });

		expect(created.response.status).toBe(201);
	};

	const session = async (name: string) => {
		const { response, jar } = await post('localhost', '/api/v1/auth/login', {
			email: `${name}@example.test`,
			password,
		});

		expect(response.status).toBe(200);

		return {
			cookie: [...jar, ...response.headers.getSetCookie().map((v) => v.split(';')[0])].join('; '),
		};
	};

	const token = async (name: string, host: string, abilities: string[]) => {
		const { response } = await post(host, '/api/v1/auth/tokens', {
			email: `${name}@example.test`,
			password,
			tokenName: 'test',
			abilities,
		});

		expect(response.status).toBe(200);

		return {
			authorization: `Bearer ${((await response.json()) as { token: string }).token}`,
		};
	};

	const member = async (name: string, workspace: number, status = 'active') =>
		fixture.admin.unsafe(
			`INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
						SELECT $1, id, 'member', $2 FROM users WHERE name = $3`,
			[workspace, status, name],
		);

	const read = async (path: string, headers: Record<string, string>) => {
		const response = await call(`/api/v1${path}`, {
			accept: 'application/json',
			...headers,
		});

		return {
			status: response.status,
			body: (await response.json().catch(() => null)) as Record<string, unknown> | null,
		};
	};

	const shows = async (headers: Record<string, string> = {}) => {
		const shown = await call('/invitation', headers);

		expect(shown.status).toBe(200);

		return /<main>([^<]*)<\/main>/.exec(await shown.text())?.[1];
	};

	const submit = async (
		path: string,
		cookie: string,
		body = '',
		headers: Record<string, string> = {},
	) => {
		const csrf = await call('/api/v1/auth/csrf', { cookie });

		const jar = [cookie, ...csrf.headers.getSetCookie().map((v) => v.split(';')[0])];

		return call(
			path,
			{
				origin: 'http://localhost',
				cookie: jar.filter(Boolean).join('; '),
				'x-csrf-token': ((await csrf.json()) as { token: string }).token,
				'content-type': 'application/x-www-form-urlencoded',
				...headers,
			},
			{ method: 'POST', body },
		);
	};

	const invite = (name: string, expires = '1 day') =>
		fixture.admin.unsafe(
			`INSERT INTO workspace_invitations (workspace_id, email_lookup, email, role, created_at, expires_at)
						SELECT 1, email_lookup, email, 'member', now(), now() + $2::interval FROM users WHERE name = $1`,
			[name, expires],
		);

	const create = async (cookie: string, slug: string) => {
		const csrf = await call('/api/v1/auth/csrf', { cookie });

		const jar = [cookie, ...csrf.headers.getSetCookie().map((v) => v.split(';')[0])];

		const response = await call(
			'/api/v1/workspaces',
			{
				origin: 'http://localhost',
				cookie: jar.filter(Boolean).join('; '),
				'x-csrf-token': ((await csrf.json()) as { token: string }).token,
				'content-type': 'application/json',
				accept: 'application/json',
			},
			{ method: 'POST', body: JSON.stringify({ slug }) },
		);

		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	};

	const owned = async (name: string) =>
		(
			await fixture.admin.unsafe(
				`SELECT t.slug FROM workspace_memberships m JOIN workspaces t ON t.id = m.workspace_id
							JOIN users u ON u.id = m.user_id
							WHERE u.name = $1 AND m.role = 'owner' AND m.status = 'active' ORDER BY t.id`,
				[name],
			)
		).map((row: { slug: string }) => row.slug);

	return {
		fixture,
		environment,
		app,
		call,
		post,
		account,
		session,
		token,
		member,
		read,
		shows,
		submit,
		invite,
		create,
		owned,
	};
}

/** The accounts, memberships and credentials every test starts from. */
async function seed(site: ReturnType<typeof visit>) {
	const { fixture, account, session, token, member } = site;

	await fixture.admin.unsafe(
		"INSERT INTO workspaces (id, slug) VALUES (1, 'first'), (2, 'two') ON CONFLICT DO NOTHING",
	);
	await fixture.admin.unsafe(
		"INSERT INTO projects (name, workspace_id) VALUES ('mine', 1), ('theirs', 2)",
	);
	await fixture.admin.unsafe(
		"INSERT INTO tasks (project_id, workspace_id) SELECT id, 1 FROM projects WHERE name = 'mine'",
	);

	for (const name of ['ada', 'sue', 'rem', 'olga']) {
		await account(name);
	}

	await account('bob', 'two.localhost');

	await member('ada', 1);
	await member('sue', 1, 'suspended');
	// An owner without a second factor, whose rights are withheld.
	await fixture.admin.unsafe(
		`INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
					SELECT 1, id, 'owner', 'active' FROM users WHERE name = 'olga'`,
	);
	await member('bob', 2);
	await fixture.admin.unsafe(
		`INSERT INTO workspace_removals (workspace_id, user_id, removed_at)
					SELECT 1, id, now() FROM users WHERE name = 'rem'`,
	);

	const visitors = {
		guest: {},
		member: await session('ada'),
		suspended: await session('sue'),
		removed: await session('rem'),
		other: await session('bob'),
	};

	const tokens = {
		here: await token('ada', 'localhost', ['projects:list']),
		elsewhere: await token('bob', 'two.localhost', ['projects:list']),
		identity: await token('bob', 'two.localhost', []),
	};

	return { ...site, visitors, tokens };
}

/** One application for every test below: booted once, stopped after the last. */
async function boot() {
	const stop = Promise.withResolvers<void>();

	const ready = Promise.withResolvers<Awaited<ReturnType<typeof seed>>>();

	const run = withPostgresProvisioningFixture(async (fixture) => {
		const root = await pageRoot({
			...ACCOUNT_PAGE_FILES,
			'pages/auth/invitation.tsx':
				'export default function Page({ state, email }) { return <main>{[state, email ?? "nobody"].join(" ")}</main>; }\n',
			'pages/home.tsx': 'export default function Page() { return <main>home</main>; }\n',
			'layout.tsx':
				'export default function Layout({ currentUser, children }) { return <div>[{currentUser ? [currentUser.email, currentUser.role ?? "no-role"].join(":") : "anonymous"}]{children}</div>; }\n',
		});

		const { default: Home } = (await import(join(root, 'resources/js/pages/home.tsx'))) as {
			default: () => null;
		};

		const web = defineRoutes({
			home: get('/home', () => view(Home, {})),
			// Says a shared cache may keep it, which a page that names a signed-in user may not.
			stored: get('/stored', () =>
				view(Home, {}, { headers: { 'cache-control': 'public, max-age=60' } }),
			),
			comment: postRoute('/comments', () => redirect('/home'), {
				auth: 'account',
				input: Comment,
			}),
			// Reads `user` without declaring `auth`: it asks for sign-in as it is read.
			needs: get('/needs', ({ user }) =>
				view(Home, {}, { headers: { 'x-account': String(user.id) } }),
			),
			mine: get('/mine', () => view(Home, {}), { auth: 'account' }),
			admin: get('/admin', () => view(Home, {}), {
				auth: 'required',
				policy: { resource: 'projects', action: 'admins' },
			}),
			shown: get('/shown/:id', () => view(Home, {}), {
				auth: 'required',
				model: Project,
				policy: { resource: 'projects', action: 'view' },
			}),
		});

		const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_access_ops_');

		const schema = resolve(import.meta.dir, '../../src/bootstrap/auth/accountSchema.ts');

		await Bun.write(
			join(root, 'src/db/migrations/0001_account_schema.ts'),
			`import { createAccountSchemaMigration } from ${JSON.stringify(schema)};\n` +
				`export default createAccountSchemaMigration('0001_account_schema', { rls: true });\n`,
		);

		const rls = resolve(import.meta.dir, '../../src/core/workspace/workspaceRlsPolicy.ts');

		await Bun.write(
			join(root, 'src/db/migrations/0002_projects.ts'),
			`import { enableWorkspaceRlsSql } from ${JSON.stringify(rls)};\n` +
				`export default {\n` +
				`  name: '0002_projects',\n` +
				`  async up(db) {\n` +
				`    await db.unsafe('CREATE TABLE projects (id SERIAL PRIMARY KEY, name TEXT NOT NULL, workspace_id INTEGER NOT NULL DEFAULT app_current_workspace_id() REFERENCES workspaces(id))');\n` +
				`    await db.unsafe(enableWorkspaceRlsSql('projects'));\n` +
				`    await db.unsafe('CREATE TABLE tasks (id SERIAL PRIMARY KEY, project_id INTEGER NOT NULL, workspace_id INTEGER NOT NULL DEFAULT app_current_workspace_id() REFERENCES workspaces(id))');\n` +
				`    await db.unsafe(enableWorkspaceRlsSql('tasks'));\n` +
				`  },\n` +
				`  async down() {},\n` +
				`};\n`,
		);

		const environment = {
			APP_ENV: 'test',
			APP_URL: 'http://localhost',
			APP_DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
			DATABASE_URL: fixture.connectionUrl(fixture.runtimeRole),
			MIGRATION_DATABASE_URL: fixture.connectionUrl(
				decodeURIComponent(new URL(process.env.MIGRATION_DATABASE_URL ?? '').username),
			),
			OPERATIONS_DATABASE_URL: fixture.connectionUrl(operationsRole),
			CACHE_DRIVER: 'redis',
			REDIS_URL: process.env.REDIS_URL ?? '',
			APP_KEY_PREFIX: `access-${crypto.randomUUID()}`,
			QUEUE_DRIVER: 'sync',
			MAIL_DRIVER: 'log',
			OTEL_SDK_DISABLED: 'true',
			SESSION_SECRET: 'workspace-access-session-secret-of-sufficient-length',
			SIGNED_URL_SECRET: 'workspace-access-signing-secret-of-sufficient-length',
			TOKEN_HASH_PEPPER: 'workspace-access-token-pepper-of-sufficient-length',
			KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		};

		const app = composeApplication(
			defineApplication({
				name: 'test',
				frontend: 'react',
				// Each workspace is served on the subdomain its slug names; `localhost` is workspace 1.
				workspaces: { subdomains: true },
				register: {
					models: [User, Project, Task],
					policies: [ProjectPolicy, TaskPolicy],
					modules: [{ name: 'abilities', abilities: { member: ['projects:list'] } }],
					jobs: [],
					listeners: [],
				},
				routes: { api, web },
				auth: defineAuth({
					model: User,
					guards: ['session', 'api'],
					registration: true,
					emailVerification: false,
				} as never),
			}),
			{ root },
		);

		try {
			await fixture.admin.unsafe(
				`CREATE ROLE ${quoteSqlIdentifier(operationsRole)} LOGIN PASSWORD ${quoteSqlLiteral(fixture.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS`,
			);
			fixture.ownRole(operationsRole);
			await app.migrations.migrate(environment);

			const server = await app.boot({
				mode: 'http',
				environment,
				migrate: false,
				server: { port: 0, hostname: '127.0.0.1' },
			});

			try {
				ready.resolve(await seed(visit(fixture, environment, app, server.server.url)));
				await stop.promise;
			} finally {
				await server.application.stop({ reason: 'TEST' });
				await server.server.stop(true);
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	run.catch(ready.reject);

	const site = await ready.promise;

	return {
		...site,
		async stop() {
			stop.resolve();
			await run;
		},
	};
}

describe('who a request is on a workspace host', () => {
	let site: Awaited<ReturnType<typeof boot>>;

	beforeAll(async () => {
		site = await boot();
	});

	afterAll(async () => {
		await site?.stop();
	});

	test('a route without auth serves a signed-in non-member as a guest', async () => {
		const { read, visitors } = site;

		// A route without `auth`: a signed-in non-member is served exactly like a guest.
		for (const path of ['/open', '/open-token', '/cached-open']) {
			expect(await read(path, visitors.member)).toEqual({ status: 200, body: asMember });

			for (const who of ['guest', 'suspended', 'removed', 'other'] as const) {
				expect([who, await read(path, visitors[who])]).toEqual([
					who,
					{ status: 200, body: asGuest },
				]);
			}
		}

		// The stored response of a guest is not the member's, and the other way round.
		expect(await read('/cached-open', visitors.member)).toEqual({
			status: 200,
			body: asMember,
		});
		expect(await read('/cached-open', {})).toEqual({ status: 200, body: asGuest });

		// The member of another workspace is themselves on its host, and a guest on this one.
		expect((await read('/open', { ...visitors.other, host: 'two.localhost' })).body).toEqual({
			...guestAnswer(2, ['theirs']),
			who: 'bob',
			role: 'member',
			abilities: true,
		});
		expect((await read('/open', { ...visitors.member, host: 'two.localhost' })).body).toEqual(
			guestAnswer(2, ['theirs']),
		);
	});

	test('auth "account" admits any signed-in account, with a role only if it is a member', async () => {
		const { read, visitors } = site;

		// `auth: 'account'`: any signed-in account, with no role unless it is a member.
		const accountPaths = [
			'/account',
			'/account-token',
			'/cached-account',
			'/projects',
			'/grouped/one',
		];

		for (const path of accountPaths) {
			expect((await read(path, {})).status).toBe(401);
			const own = path === '/projects' ? expect.anything() : asMember;

			expect([path, await read(path, visitors.member)]).toEqual([path, { status: 200, body: own }]);

			for (const [name, who] of [
				['suspended', 'sue'],
				['removed', 'rem'],
				['other', 'bob'],
			] as const) {
				expect([path, name, await read(path, visitors[name])]).toEqual([
					path,
					name,
					{ status: 200, body: asAccount(who) },
				]);
			}
		}

		expect((await read('/policed', visitors.member)).status).toBe(200);
		expect((await read('/policed', visitors.other)).status).toBe(403);
	});

	test('required and verified routes refuse non-members, and guest routes everyone signed in', async () => {
		const { read, visitors, tokens } = site;

		// `required` and `verified` keep refusing non-members.
		for (const path of ['/member', '/verified']) {
			expect((await read(path, {})).status).toBe(401);
			expect((await read(path, visitors.member)).status).toBe(200);
			expect((await read(path, tokens.here)).status).toBe(200);

			for (const who of ['suspended', 'removed', 'other'] as const) {
				const refused = await read(path, visitors[who]);

				expect([who, refused.status, refused.body?.error]).toEqual([
					who,
					403,
					expect.stringContaining('not a member of this workspace'),
				]);
			}

			for (const bearer of [tokens.elsewhere, tokens.identity]) {
				const refused = await read(path, bearer);

				expect([refused.status, refused.body?.error]).toEqual([
					403,
					expect.stringContaining('This API token does not give access to this workspace.'),
				]);
			}
		}

		// A guest route turns every signed-in visitor away.
		expect((await read('/guest-only', {})).status).toBe(200);

		for (const who of ['member', 'suspended', 'removed', 'other'] as const) {
			expect((await read('/guest-only', visitors[who])).status).toBe(302);
		}
	});

	test('a token reaches only the workspace it was created in, whatever it loses', async () => {
		const { read, tokens, fixture } = site;

		// Tokens reach only the routes that admit them, and never another workspace.
		for (const path of ['/account', '/cached-account']) {
			for (const bearer of Object.values(tokens)) {
				expect((await read(path, bearer)).body?.error).toBe(
					'This route does not accept API tokens.',
				);
			}
		}

		// An open route does not read the token: whoever sends one is a guest there.
		for (const path of ['/open', '/cached-open']) {
			for (const bearer of Object.values(tokens)) {
				expect((await read(path, bearer)).body).toEqual(asGuest);
			}
		}

		for (const path of ['/open-token', '/account-token']) {
			const refused = await read(path, tokens.elsewhere);

			expect([path, refused.status, refused.body?.error]).toEqual([
				path,
				403,
				expect.stringContaining('This API token does not give access to this workspace.'),
			]);
		}

		expect((await read('/open-token', tokens.identity)).body).toEqual(asGuest);
		expect((await read('/account-token', tokens.identity)).body).toEqual(asAccount('unnamed'));

		// Losing an ability narrows the token: it does not become one issued in no workspace.
		const scoped = "UPDATE api_tokens SET abilities = $1 WHERE abilities LIKE '%projects:%'";

		await fixture.admin.unsafe(scoped, ['["gone:ability"]']);

		for (const path of ['/open-token', '/account-token']) {
			expect([path, (await read(path, tokens.elsewhere)).status]).toEqual([path, 403]);
		}

		await fixture.admin.unsafe(scoped.replace('%projects:%', '%gone:%'), ['["projects:list"]']);
	});

	test('an owner whose rights are withheld is told what is missing', async () => {
		const { call, read, session, visitors, fixture } = site;

		const olga = await session('olga');

		const [project] = await fixture.admin.unsafe("SELECT id FROM projects WHERE name = 'mine'");

		const [task] = await fixture.admin.unsafe('SELECT id FROM tasks');

		const nested = `/projects/${project.id}/tasks/${task.id}`;

		for (const path of [
			'/admins',
			`/records/${project.id}`,
			`/asked/${project.id}`,
			`/projects/${project.id}/tasks`,
			nested,
		]) {
			expect([path, await read(path, olga)]).toEqual([path, { status: 403, body: withheld }]);
		}

		// A member is refused as ever.
		expect((await read('/admins', visitors.member)).body?.code).toBe('forbidden');

		for (const path of [`/records/${project.id}`, `/projects/${project.id}/tasks`, nested]) {
			expect([path, (await read(path, visitors.member)).status]).toEqual([path, 404]);
		}

		for (const path of ['/admin', `/shown/${project.id}`]) {
			const refused = await call(path, olga);

			expect(refused.status).toBe(403);
			expect(await refused.text()).toContain(withheld.error);
		}
	});

	test('pages keep the signed-in header, and private answers stay out of shared caches', async () => {
		const { call, visitors } = site;

		// Pages: the layout keeps the signed-in header, and `account` asks to sign in.
		const page = await call('/home', visitors.other);

		expect(page.status).toBe(200);
		expect(page.headers.get('cache-control')).toBe('private, no-store');
		expect(await page.text()).toContain(
			'[bob@example.test:no-role]<div id="strata-page"><main>home</main>',
		);
		expect(await (await call('/mine', visitors.other)).text()).toContain(
			'[bob@example.test:no-role]',
		);
		expect(await (await call('/home', visitors.member)).text()).toContain(
			'[ada@example.test:member]',
		);

		for (const who of ['member', 'other'] as const) {
			const stored = await call('/stored', visitors[who]);

			expect([who, stored.headers.get('cache-control')]).toEqual([who, 'private, no-store']);
		}

		// The first visit is given its CSRF cookie, which no shared cache may keep.
		const unknown = await call('/stored');

		expect(unknown.headers.get('cache-control')).toBe('private, no-store');
		const known = unknown.headers.getSetCookie()[0]?.split(';')[0] ?? '';

		expect((await call('/stored', { cookie: known })).headers.get('cache-control')).toBe(
			'public, max-age=60',
		);

		// An API route that needs sign-in answers privately unless it says otherwise.
		for (const [path, expected] of [
			['/api/v1/member', 'private, no-store'],
			['/api/v1/account', 'private, no-store'],
			['/api/v1/cached-account', 'private, must-revalidate'],
			['/api/v1/open', null],
		]) {
			const answered = await call(path ?? '', {
				accept: 'application/json',
				...visitors.member,
			});

			expect([path, answered.status, answered.headers.get('cache-control')]).toEqual([
				path,
				200,
				expected,
			]);
		}

		expect(await (await call('/home')).text()).toContain('[anonymous]');
		expect((await call('/mine', visitors.other)).status).toBe(200);
		expect((await call('/mine')).headers.get('location')).toContain('/login');
	});

	test('sign-in is asked for only where it can help, and returns to a page', async () => {
		const { call, submit, visitors } = site;

		// Signing in cannot help someone signed in already, who is told why instead.
		expect((await call('/needs')).headers.get('location')).toContain('/login');
		expect((await call('/needs', visitors.member)).status).toBe(200);

		for (const who of ['suspended', 'removed', 'other'] as const) {
			const refused = await call('/needs', visitors[who]);

			expect([who, refused.status]).toEqual([who, 403]);
			expect(await refused.text()).toContain('not a member of this workspace');
		}

		// A post cannot be replayed after signing in: it returns to the page that posted.
		for (const [referer, back] of [
			['http://localhost/home?page=2', '%2Fhome%3Fpage%3D2'],
			['https://elsewhere.test/home', '%2F'],
		]) {
			const posted = await submit('/comments', '', 'body=hello', { referer: referer ?? '' });

			expect(posted.headers.get('location')).toBe(`/login?redirect=${back}`);
		}
	});

	test('a refused form returns to the public page that posted it', async () => {
		const { call, submit, visitors } = site;

		// A comment form on a public page, posting to an `account` route: the refusal returns
		// to the page, which shows it to the account that posted, member or not.
		for (const who of ['member', 'other'] as const) {
			const refused = await submit('/comments', visitors[who].cookie, 'body=', {
				referer: 'http://localhost/home',
			});

			expect([who, refused.status, refused.headers.get('location')]).toEqual([who, 303, '/home']);

			const kept = refused.headers.getSetCookie()[0]?.split(';')[0] ?? '';

			const shown = await call('/home', { cookie: `${visitors[who].cookie}; ${kept}` });

			// The page takes the refusal and removes the cookie that carried it.
			expect([who, shown.headers.getSetCookie().join()]).toEqual([
				who,
				expect.stringContaining('_form=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'),
			]);

			const guest = await call('/home', { cookie: kept });

			expect(guest.headers.getSetCookie().join()).not.toContain('_form=;');
		}
	});

	test('the invitation page shows each visitor where they stand', async () => {
		const { call, shows, submit, invite, read, account, session, fixture, visitors } = site;

		// Signed out, and signing in comes back.
		// The account pages give a non-member no role either.
		expect(await (await call('/invitation', visitors.other)).text()).toContain(
			'[bob@example.test:no-role]',
		);

		expect(await shows()).toBe('signed-out nobody');

		const intended = (await call('/invitation')).headers
			.getSetCookie()
			.find((cookie) => cookie.includes('%2Finvitation'));

		const signedIn = await submit(
			'/login',
			intended?.split(';')[0] ?? '',
			new URLSearchParams({ email: 'bob@example.test', password }).toString(),
		);

		expect(signedIn.headers.get('location')).toBe('/invitation');

		// An address nobody has proven is told nothing about invitations.
		const bob = visitors.other.cookie;

		await invite('bob');
		expect(await shows(visitors.other)).toBe('unverified bob@example.test');
		expect((await submit('/invitation', bob)).status).toBe(403);

		await fixture.admin.unsafe(
			"UPDATE users SET email_verified_at = now() WHERE name IN ('ada', 'bob', 'rem')",
		);
		expect(await shows(visitors.member)).toBe('member ada@example.test');
		expect(await shows(visitors.removed)).toBe('none rem@example.test');
		expect(await shows(visitors.other)).toBe('invited bob@example.test');

		const accepted = await submit('/invitation', bob);

		expect([accepted.status, accepted.headers.get('location')]).toEqual([302, '/']);
		expect(await shows(visitors.other)).toBe('member bob@example.test');
		expect((await read('/member', visitors.other)).status).toBe(200);

		await invite('rem', '-1 minute');
		expect(await shows(visitors.removed)).toBe('none rem@example.test');

		const standing = () =>
			fixture.admin.unsafe(
				'SELECT user_id, role, status FROM workspace_memberships WHERE workspace_id = 1 ORDER BY user_id',
			);

		// An invitation older than the account's removal, and one for a suspended member.
		await fixture.admin.unsafe(
			"UPDATE workspace_invitations SET created_at = now() - interval '1 day', expires_at = now() + interval '1 day' WHERE email = (SELECT email FROM users WHERE name = 'rem')",
		);
		await fixture.admin.unsafe("UPDATE users SET email_verified_at = now() WHERE name = 'sue'");
		await invite('sue');

		const before = await standing();

		for (const [name, visitor] of [
			['rem', visitors.removed],
			['sue', visitors.suspended],
		] as const) {
			expect(await shows(visitor)).toBe(`none ${name}@example.test`);
			await submit('/invitation', visitor.cookie);
		}

		expect(await standing()).toEqual(before);

		// A membership still pending is an invitation by itself.
		await account('ivy');
		await fixture.admin.unsafe("UPDATE users SET email_verified_at = now() WHERE name = 'ivy'");
		await site.member('ivy', 1, 'invited');
		expect(await shows(await session('ivy'))).toBe('invited ivy@example.test');
	});

	test('a signed-in account creates a workspace it owns, up to the limit', async () => {
		const { account, session, post, read, create, owned, environment, fixture } = site;

		// The workspaces above were inserted with their ids.
		await fixture.admin.unsafe("SELECT setval('workspaces_id_seq', 2)");

		await account('eve');
		const eve = (await session('eve')).cookie;

		expect((await create('', 'eves')).status).toBe(401);

		const made = await create(eve, 'eves');

		// The request stays in the workspace it came to.
		expect(made).toEqual({
			status: 200,
			body: {
				id: expect.any(Number),
				slug: 'eves',
				url: 'http://eves.localhost',
				projects: ['mine'],
			},
		});

		// Its host serves it at once, and the owner signs in there.
		const there = await post('eves.localhost', '/api/v1/auth/login', {
			email: 'eve@example.test',
			password,
		});

		const onIt = [...there.jar, ...there.response.headers.getSetCookie()]
			.map((value) => value?.split(';', 1).join(''))
			.join('; ');

		expect((await read('/member', { host: 'eves.localhost', cookie: onIt })).body).toEqual({
			...guestAnswer(made.body.id as number, []),
			who: 'eve',
			// An owner reads as a member until the second factor is set up.
			role: 'member',
			abilities: true,
		});
		expect(await owned('eve')).toEqual(['eves']);
		expect((await create(eve, 'eves')).status).toBe(422);
		expect((await create(eve, 'two')).status).toBe(422);
		expect((await create(eve, 'Not--a-slug')).status).toBe(422);
		expect(await owned('eve')).toEqual(['eves']);

		for (let index = 2; index < 10; index += 1) {
			expect((await create(eve, `eves-${index}`)).status).toBe(200);
		}

		// Nine owned, and a second creation while the first is uncommitted: the limit holds.
		const [{ id: eveId }] = await fixture.admin.unsafe("SELECT id FROM users WHERE name = 'eve'");

		const first = new SQL(environment.APP_DATABASE_URL, { max: 1 });

		const second = new SQL(environment.APP_DATABASE_URL, { max: 1 });

		const creates = async (db: SQL, slug: string) => {
			const [row] = await db`SELECT strata_create_workspace(${slug}, ${eveId}) AS id`;

			return row.id as number;
		};

		try {
			let waiting: Promise<number> | undefined;

			await first.begin(async (transaction) => {
				expect(await creates(transaction, 'tenth')).toBeGreaterThan(0);

				let settled = false;

				waiting = creates(second, 'eleventh').finally(() => {
					settled = true;
				});

				const blocked = async () =>
					(
						await fixture.admin.unsafe(
							`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database =
								(SELECT oid FROM pg_database WHERE datname = current_database())`,
						)
					).length > 0;

				while (!settled && !(await blocked())) {
					await Bun.sleep(10);
				}
			});

			expect(await waiting).toBe(0);
		} finally {
			await first.close();
			await second.close();
		}

		expect((await create(eve, 'twelfth')).body.code).toBe('workspace_limit');
		expect(await owned('eve')).toHaveLength(10);

		// The runtime login still cannot write `workspaces`.
		const runtime = new SQL(environment.APP_DATABASE_URL);

		try {
			await expect(
				runtime.unsafe("INSERT INTO workspaces (slug) VALUES ('forged')").execute(),
			).rejects.toThrow('permission denied');
		} finally {
			await runtime.close();
		}
	});

	test('the database function guards what the runtime login can call', async () => {
		const { account, environment, fixture } = site;

		await account('gil');

		const [{ id }] = await fixture.admin.unsafe("SELECT id FROM users WHERE name = 'gil'");

		const runtime = new SQL(environment.APP_DATABASE_URL, { max: 1 });

		/** Calls the function in a transaction that is rolled back, and reads the scope after it. */
		const attempt = async (slug: string) => {
			let kept: unknown;

			await expect(
				runtime.begin(async (transaction) => {
					await transaction`SELECT set_config('app.account_identifier', 'kept', true)`;
					await transaction`SELECT strata_create_workspace(${slug}, ${id})`;

					[{ kept }] =
						await transaction`SELECT current_setting('app.account_identifier', true) AS kept`;

					throw new Error('rolled back');
				}),
			).rejects.toThrow('rolled back');

			return kept;
		};

		try {
			expect(await attempt('a'.repeat(63))).toBe('kept');

			for (const slug of ['a'.repeat(64), 'Not--a']) {
				await expect(
					runtime`SELECT strata_create_workspace(${slug}, ${id})`.execute(),
				).rejects.toThrow('Invalid workspace slug.');
			}

			await fixture.admin.unsafe('UPDATE users SET is_active = false WHERE id = $1', [id]);
			await expect(
				runtime`SELECT strata_create_workspace('idle', ${id})`.execute(),
			).rejects.toThrow('No active account to own the workspace.');
		} finally {
			await runtime.close();
		}

		const [declared] = await fixture.admin.unsafe(
			"SELECT proacl::text AS acl, proconfig::text AS config FROM pg_proc WHERE proname = 'strata_create_workspace'",
		);

		// An entry without a grantee is PUBLIC's.
		expect(declared.acl).not.toMatch(/[{,]=/);
		expect(declared.config).toBe('{"search_path=public, pg_temp"}');
	});

	test('the command line gives an existing, active account the owner role', async () => {
		const { app, environment, fixture, owned } = site;

		const commands = app.accountCommands;

		const created = await commands?.createWorkspace?.('from-cli', environment, 'ADA@example.test');

		expect(created?.slug).toBe('from-cli');
		expect(await owned('ada')).toEqual(['from-cli']);
		await expect(
			commands?.createWorkspace?.('nobody', environment, 'nobody@example.test'),
		).rejects.toThrow('No active account has the email nobody@example.test.');
		expect(
			await fixture.admin.unsafe("SELECT 1 FROM workspaces WHERE slug = 'nobody'"),
		).toHaveLength(0);

		await fixture.admin.unsafe("UPDATE users SET is_active = false WHERE name = 'olga'");
		await expect(
			commands?.createWorkspace?.('ghost', environment, 'olga@example.test'),
		).rejects.toThrow('No active account has the email olga@example.test.');
	});
});
