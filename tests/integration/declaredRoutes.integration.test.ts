/**
 * Declared routes over a real server: PostgreSQL with row-level security, Redis as the cache,
 * browser sessions and API tokens.
 */
import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { defineJob } from '#bootstrap/jobs';
import { Policy } from '#core/auth/policy';
import { defineModel, field } from '#core/database/modelAuthoring';
import { FormRequest } from '#core/http/formRequest';
import { defineJsonResource } from '#core/http/resources';
import { rule } from '#core/validation/rules';

import { composeApplication } from '../../src/bootstrap/application/compose';
import { defineApplication } from '../../src/bootstrap/application/definition';
import { URL_TOKEN } from '../../src/bootstrap/applicationTokens';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { type Context, defineRoutes, get, post, resource, view } from '../../src/bootstrap/routes';
import { CORE_VIEW_RENDERER_TOKEN } from '../../src/core/view/tokens';
import { quoteSqlIdentifier, quoteSqlLiteral } from '../../src/core/workspace/postgresAppRole';
import { runWithWorkspace } from '../../src/core/workspace/workspaceContext';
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
	fields: {
		id: field.number(),
		project_id: field.number(),
		title: field.string(),
		done: field.boolean(),
		updated_at: field.timestamp(),
	},
}) {
	static $fillable = ['title', 'done', 'project_id'] as const;
	static $timestamps = false;
}

/** Keyed by a `uuid` column, which a model declares as a string. */
class Badge extends defineModel({
	table: 'badges',
	fields: { id: field.string(), name: field.string() },
}) {
	static $timestamps = false;
}

class StoreTask extends FormRequest.rules({ title: [rule.required(), rule.string()] }) {}

const projectResource = defineJsonResource<Project>()({
	name: { schema: { type: 'string' }, read: (project) => project.get('name') },
});

const taskResource = defineJsonResource<Task>()({
	id: { schema: { type: 'integer' }, read: (task) => task.get('id') },
	title: { schema: { type: 'string' }, read: (task) => task.get('title') },
	done: { schema: { type: 'boolean' }, read: (task) => task.get('done') },
});

class ProjectPolicy extends Policy {
	override viewAny() {
		return true;
	}
	override view(_user: unknown, project: Project) {
		return project.get('name') !== 'hidden';
	}
	override update() {
		return true;
	}
}

class BadgePolicy extends Policy {
	override view() {
		return true;
	}
	override update() {
		return true;
	}
}

class TaskPolicy extends Policy {
	override viewAny() {
		return true;
	}
	override create() {
		return true;
	}
	override view() {
		return true;
	}
	override update() {
		return true;
	}
	override delete(user: { role?: string }) {
		return user.role === 'admin';
	}
	toggle() {
		return true;
	}
	peek() {
		return true;
	}
	file() {
		return true;
	}
	stats() {
		return true;
	}
}

class BadgeController {
	update({ record }: Context<{ record: Badge }>) {
		return { name: record.get('name') };
	}
}

class BadgeTaskController {
	index() {
		return [];
	}
}

class ProjectController {
	index({ page }: Context) {
		return Project.query().paginate(page);
	}
	store() {
		return Project.create({ name: 'new' });
	}
	show({ record }: Context<{ record: Project }>) {
		return record;
	}
	update({ record }: Context<{ record: Project }>) {
		return record;
	}
	async destroy() {}
}

class TaskController {
	index({ parent, page }: Context<{ parent: Project }>) {
		return Task.query()
			.where({ project_id: parent.get('id') })
			.orderBy({ id: 'asc' })
			.paginate(page);
	}
	async store({ parent, input, authorize }: Context<{ parent: Project; input: typeof StoreTask }>) {
		await authorize('tasks', 'create', parent);

		return Task.create({ ...input, project_id: parent.get('id'), done: false });
	}
	show({ record }: Context<{ record: Task }>) {
		return record;
	}
	update({ record, input }: Context<{ record: Task; input: typeof StoreTask }>) {
		return record.update(input);
	}
	async destroy({ record }: Context<{ record: Task }>) {
		await record.delete();
	}
	toggle({ record }: Context<{ record: Task }>) {
		return record.update({ done: !record.get('done') });
	}
	file({ record, params }: Context<{ record: Task }>) {
		// A `Response` of its own, since a member route otherwise sends the record it returns.
		return Response.json({ bound: record.get('id'), id: params.id, file: params.file });
	}
	async stats({ parent }: Context<{ parent: Project }>) {
		return {
			tasks: await Task.query()
				.where({ project_id: parent.get('id') })
				.count(),
		};
	}
}

let loads = 0;

const linked: string[] = [];

/** Each page names the route it links to, as a page of an application does. */
const pageSource = (name: string) =>
	`import { route } from '#bootstrap/react';
export default function Page({ name }: { name: string }) {
	return <p>{'${name}|' + name + '|' + route('dashboard')}</p>;
}
`;

const LinkJob = defineJob({
	name: 'declared-routes.link',
	handle: async (_payload: object, _context, { url }) => {
		linked.push(await url('dashboard'));
	},
});

const api = defineRoutes({
	projects: resource('/projects', ProjectController, {
		model: Project,
		output: projectResource,
	}),
	tasks: resource('/projects/:project/tasks', TaskController, {
		model: Task,
		parent: Project,
		input: { store: StoreTask, update: StoreTask },
		output: taskResource,
		requireIfMatch: true,
		routes: {
			toggle: post('/:id/toggle', 'toggle', { output: taskResource }),
			stats: get('/stats', 'stats'),
			// A record route with a second parameter, and one that names an ability of its own.
			file: get('/:id/files/:file', 'file'),
			peek: post('/:id/peek', 'toggle', { ability: 'tasks:view' }),
		},
	}),
	whoami: get(
		'/whoami',
		({ user, url }) => ({
			id: user.id,
			role: user.role ?? '',
			link: url('api.tasks.show', { project: 1, id: 2 }),
		}),
		{ tokenAbility: 'tasks:view' },
	),
	badge: get('/badges/:id', ({ record }) => ({ name: (record as Badge).get('name') }), {
		model: Badge,
		policy: false,
	}),
	medals: resource('/medals', BadgeController, {
		model: Badge,
		only: ['update'],
		policy: 'badges',
	}),
	badgeTasks: resource('/badges/:badge/tasks', BadgeTaskController, {
		model: Task,
		parent: { model: Badge, column: 'project_id' },
		only: ['index'],
	}),
	named: get('/named/:id', () => ({}), { model: Project, key: 'name', policy: false }),
	echo: get('/echo/:slug', ({ params }) => params, { tokenAbility: 'tasks:view' }),
	open: get('/open', ({ visitor }) => ({ signedIn: visitor !== null })),
	cached: get('/cached', ({ user }) => ({ loads: ++loads, role: user.role ?? '' }), {
		cache: {},
		tokenAbility: 'tasks:view',
	}),
});

const password = 'Correct-Horse-Battery-9!';

test(
	'declared routes guard, bind, cache and link over a real server',
	() =>
		withPostgresProvisioningFixture(async (fixture) => {
			const root = await pageRoot({
				...ACCOUNT_PAGE_FILES,
				'pages/dashboard.tsx': pageSource('dashboard'),
				'pages/mail.tsx': pageSource('mail'),
			});

			const { default: Dashboard } = (await import(
				join(root, 'resources/js/pages/dashboard.tsx')
			)) as {
				default: (props: { name: string }) => null;
			};

			const web = defineRoutes({
				dashboard: get('/dashboard', ({ user }) => view(Dashboard, { name: user.name ?? '' }), {
					auth: 'required',
				}),
			});

			const operationsRole = fixture.ownerRole.replace('strata_perm_owner_', 'strata_routes_ops_');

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
					`const workspace = 'workspace_id INTEGER NOT NULL DEFAULT app_current_workspace_id() REFERENCES workspaces(id)';\n` +
					`export default {\n` +
					`  name: '0002_projects',\n` +
					`  async up(db) {\n` +
					`    await db.unsafe('CREATE TABLE projects (id SERIAL PRIMARY KEY, name TEXT NOT NULL, ' + workspace + ', UNIQUE (workspace_id, id))');\n` +
					`    await db.unsafe('CREATE TABLE tasks (id SERIAL PRIMARY KEY, project_id INTEGER NOT NULL, title TEXT NOT NULL, done BOOLEAN NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), ' + workspace + ', FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id))');\n` +
					`    await db.unsafe('CREATE TABLE badges (id UUID PRIMARY KEY, name TEXT NOT NULL, ' + workspace + ')');\n` +
					`    for (const table of ['projects', 'tasks', 'badges']) await db.unsafe(enableWorkspaceRlsSql(table));\n` +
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
				QUEUE_DRIVER: 'sync',
				MAIL_DRIVER: 'log',
				OTEL_SDK_DISABLED: 'true',
				SESSION_SECRET: 'declared-routes-session-secret-of-sufficient-length',
				SIGNED_URL_SECRET: 'declared-routes-signing-secret-of-sufficient-length',
				TOKEN_HASH_PEPPER: 'declared-routes-token-pepper-of-sufficient-length',
				KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
			};

			const abilities = [
				'projects:list',
				'projects:view',
				'tasks:list',
				'tasks:view',
				'tasks:create',
				'tasks:update',
				'tasks:delete',
				'tasks:toggle',
				'tasks:stats',
				'tasks:peek',
				'tasks:file',
				'medals:update',
				'badges:view',
				'badges:update',
			];

			const app = composeApplication(
				defineApplication({
					name: 'test',
					frontend: 'react',
					workspaces: { publicHost: async () => 1 },
					register: {
						models: [User, Project, Task, Badge],
						policies: [ProjectPolicy, TaskPolicy, BadgePolicy],
						modules: [
							{
								name: 'abilities',
								// Some role must hold every ability a route asks for.
								abilities: {
									member: [...abilities, 'projects:create', 'projects:update', 'projects:delete'],
								},
							},
						],
						jobs: [LinkJob],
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
					await fixture.admin.unsafe(
						"INSERT INTO workspaces (id, slug) VALUES (1, 'first') ON CONFLICT DO NOTHING",
					);
					await fixture.admin.unsafe(
						`GRANT USAGE ON SCHEMA public TO ${quoteSqlIdentifier(operationsRole)}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${quoteSqlIdentifier(operationsRole)}`,
					);
					await fixture.admin.unsafe(
						"INSERT INTO projects (id, name, workspace_id) VALUES (1, 'one', 1), (2, 'two', 1), (3, 'hidden', 1); INSERT INTO tasks (id, project_id, title, done, workspace_id) VALUES (1, 1, 'first', false, 1), (2, 2, 'other', false, 1), (3, 3, 'unseen', false, 1); SELECT setval('tasks_id_seq', 3)",
					);

					const call = (path: string, init?: RequestInit) =>
						fetch(new URL(path, server.server.url), { redirect: 'manual', ...init });

					const csrfFor = async (jar: string) => {
						const response = await call('/api/v1/auth/csrf', { headers: { cookie: jar } });

						const { token } = (await response.json()) as { token: string };

						const set = response.headers.getSetCookie().map((value) => value.split(';')[0]);

						return { token, cookie: [jar, ...set].filter(Boolean).join('; ') };
					};

					const browser = (cookie: string, token: string) => ({
						cookie,
						host: 'localhost',
						origin: 'http://localhost',
						'x-csrf-token': token,
						'content-type': 'application/json',
						accept: 'application/json',
					});

					const register = async (email: string) => {
						const { cookie, token } = await csrfFor('');

						const created = await call('/api/v1/auth/register', {
							method: 'POST',
							headers: browser(cookie, token),
							body: JSON.stringify({ name: email.split('@')[0], email, password }),
						});

						expect(created.status).toBe(201);
					};

					await register('ada@example.test');
					await fixture.admin.unsafe(
						"INSERT INTO workspace_memberships (workspace_id, user_id, role, status) SELECT 1, id, 'member', 'active' FROM users",
					);

					const signIn = await csrfFor('');

					const login = await call('/api/v1/auth/login', {
						method: 'POST',
						headers: browser(signIn.cookie, signIn.token),
						body: JSON.stringify({ email: 'ada@example.test', password }),
					});

					expect(login.status).toBe(200);
					const session = [
						signIn.cookie,
						...login.headers.getSetCookie().map((value) => value.split(';')[0]),
					].join('; ');

					const issue = async (granted: readonly string[]) => {
						const { cookie, token } = await csrfFor('');

						const issued = await call('/api/v1/auth/tokens', {
							method: 'POST',
							headers: browser(cookie, token),
							body: JSON.stringify({
								email: 'ada@example.test',
								password,
								tokenName: 'test',
								abilities: granted,
							}),
						});

						expect(issued.status).toBe(200);

						return ((await issued.json()) as { token: string }).token;
					};

					const full = await issue(abilities);

					const reader = await issue(['tasks:view']);

					const bearer = (token: string, headers: Record<string, string> = {}) => ({
						authorization: `Bearer ${token}`,
						...headers,
					});

					const api1 = '/api/v1';

					// Signing in is required wherever no rule opens the route.
					expect((await call(`${api1}/whoami`)).status).toBe(401);
					expect(await (await call(`${api1}/open`)).json()).toEqual({ signedIn: false });
					const page = await call('/dashboard');

					expect(page.status).toBe(302);
					expect(page.headers.get('location')).toContain('/login');
					expect(
						await (await call('/dashboard', { headers: { cookie: session } })).text(),
					).toContain('<p>dashboard|ada|/dashboard</p>');
					expect(await (await call(`${api1}/whoami`, { headers: bearer(full) })).json()).toEqual({
						id: expect.anything(),
						role: 'member',
						link: '/api/v1/projects/1/tasks/2',
					});

					// A record belongs to the parent in its path, and the parent must be viewable.
					const list = await call(`${api1}/projects/1/tasks`, { headers: bearer(full) });

					expect(await list.json()).toMatchObject({ data: [{ id: 1, title: 'first' }] });
					expect((await call(`${api1}/projects/1/tasks/2`, { headers: bearer(full) })).status).toBe(
						404,
					);
					expect(
						(await call(`${api1}/projects/777/tasks/1`, { headers: bearer(full) })).status,
					).toBe(404);
					expect((await call(`${api1}/projects/3/tasks/3`, { headers: bearer(full) })).status).toBe(
						404,
					);
					expect((await call(`${api1}/projects/3/tasks`, { headers: bearer(full) })).status).toBe(
						404,
					);
					expect(
						await (await call(`${api1}/projects/1/tasks/stats`, { headers: bearer(full) })).json(),
					).toEqual({ tasks: 1 });

					for (const path of ['/projects/abc/tasks', '/projects/abc/tasks/1']) {
						expect((await call(`${api1}${path}`, { headers: bearer(full) })).status).toBe(404);
					}

					// A segment that a `uuid` key, or any column, cannot hold names no record.
					const uuid = '123e4567-e89b-42d3-a456-426614174000';

					await fixture.admin.unsafe(
						`INSERT INTO badges (id, name, workspace_id) VALUES ('${uuid}', 'gold', 1)`,
					);
					expect(await (await call(`${api1}/badges/${uuid}`)).json()).toEqual({ name: 'gold' });

					for (const [path, init] of [
						['/badges/nope', {}],
						['/badges/%00', {}],
						['/medals/nope', { method: 'PATCH', headers: bearer(full) }],
						['/medals/nope', { method: 'PATCH', headers: bearer(full, { 'if-match': '*' }) }],
						['/badges/nope/tasks', { headers: bearer(full) }],
						['/named/a%00b', {}],
					] as const) {
						const response = await call(`${api1}${path}`, init);

						expect([path, response.status]).toEqual([path, 404]);
					}

					// The record of a member route is `:id`, whatever parameters follow it.
					const file = async (path: string) =>
						call(`${api1}/projects/1/tasks/${path}`, { headers: bearer(full) });

					expect(await (await file('1/files/2')).json()).toEqual({ bound: 1, id: '1', file: '2' });
					expect((await file('2/files/1')).status).toBe(404);
					expect((await file('999/files/1')).status).toBe(404);
					// What Bun puts on the request is copied, so a handler can return it.
					expect(await (await call(`${api1}/echo/a`, { headers: bearer(full) })).json()).toEqual({
						slug: 'a',
					});

					// An ability a route names is required besides the derived one, never instead.
					expect(
						(
							await call(`${api1}/projects/1/tasks/1/peek`, {
								method: 'POST',
								headers: bearer(reader),
							})
						).status,
					).toBe(403);

					// Token abilities follow the resource's name, for extra routes too.
					expect(
						(await call(`${api1}/projects/1/tasks/1`, { headers: bearer(reader) })).status,
					).toBe(200);
					expect((await call(`${api1}/projects/1/tasks`, { headers: bearer(reader) })).status).toBe(
						403,
					);
					expect(
						(
							await call(`${api1}/projects/1/tasks/1/toggle`, {
								method: 'POST',
								headers: bearer(reader),
							})
						).status,
					).toBe(403);

					// `requireIfMatch` on the resource covers its extra member writes.
					const toggle = (headers: Record<string, string>) =>
						call(`${api1}/projects/1/tasks/1/toggle`, {
							method: 'POST',
							headers: bearer(full, headers),
						});

					expect((await toggle({})).status).toBe(412);
					expect((await toggle({ 'if-match': '"stale"' })).status).toBe(412);
					const toggled = await toggle({ 'if-match': '*' });

					expect(await toggled.json()).toEqual({ id: 1, title: 'first', done: true });

					const created = await call(`${api1}/projects/2/tasks`, {
						method: 'POST',
						// The parent is not what is written, so a condition is not about it.
						headers: bearer(full, {
							'content-type': 'application/json',
							'if-match': '"stale"',
						}),
						body: JSON.stringify({ title: 'made' }),
					});

					expect(created.status).toBe(201);

					// `requireIfMatch` demands the version that `show` sends.
					const patch = (headers: Record<string, string>) =>
						call(`${api1}/projects/1/tasks/1`, {
							method: 'PATCH',
							headers: bearer(full, { 'content-type': 'application/json', ...headers }),
							body: JSON.stringify({ title: 'renamed' }),
						});

					expect((await patch({})).status).toBe(412);
					const shown = await call(`${api1}/projects/1/tasks/1`, { headers: bearer(full) });

					const etag = shown.headers.get('etag') ?? '';

					// No cache may keep a resource's records, with or without a version tag.
					expect(shown.headers.get('cache-control')).toBe('private, no-store');
					expect((await patch({ 'if-match': '"stale"' })).status).toBe(412);
					expect((await patch({ 'if-match': etag })).status).toBe(200);
					// The role decides deleting, the token alone does not; a member route conceals the denial.
					expect(
						(
							await call(`${api1}/projects/1/tasks/1`, {
								method: 'DELETE',
								headers: bearer(full, { 'if-match': '*' }),
							})
						).status,
					).toBe(404);
					// A write is checked against If-Match wherever the client sends it.
					const write = await csrfFor(session);

					const rename = (headers: Record<string, string>) =>
						call(`${api1}/projects/1`, {
							method: 'PATCH',
							headers: { ...browser(write.cookie, write.token), ...headers },
							body: '{}',
						});

					expect((await rename({ 'if-match': '"stale"' })).status).toBe(412);

					// A stored response is never served to another role or a narrower credential.
					const run = `${api1}/cached?run=${crypto.randomUUID()}`;

					const read = async (headers: Record<string, string>) =>
						(await (await call(run, { headers })).json()) as { loads: number; role: string };

					const first = await read(bearer(full));

					expect(await read(bearer(full))).toEqual(first);
					expect((await read(bearer(reader))).loads).toBeGreaterThan(first.loads);
					const asSession = await read({ cookie: session });

					expect(asSession.loads).toBeGreaterThan(first.loads);
					// A demoted owner is not answered from what the owner read.
					await fixture.admin.unsafe("UPDATE workspace_memberships SET role = 'owner'");
					const owned = await read(bearer(full));

					expect(owned.loads).toBeGreaterThan(asSession.loads);
					expect(await read(bearer(full))).toEqual(owned);
					await fixture.admin.unsafe("UPDATE workspace_memberships SET role = 'member'");
					expect(await read(bearer(full))).toEqual(first);
					// Jobs, listeners, commands and mail link to routes by name.
					for (const mode of ['command', 'worker'] as const) {
						const booted = await app.boot({ mode, environment });

						try {
							const link = booted.url('api.projects.show', { id: 1 });

							expect(link).toBe('/api/v1/projects/1');
							expect(booted.context.container.resolve(URL_TOKEN)('dashboard')).toBe('/dashboard');
							linked.length = 0;
							await runWithWorkspace({ id: 1, slug: 'default' }, () =>
								booted.queue.dispatch(new LinkJob(), {}),
							);
							expect(linked).toEqual(['http://localhost/dashboard']);
							const mail = await booted.context.container
								.resolve(CORE_VIEW_RENDERER_TOKEN)
								.render('mail', { name: 'ada' });

							expect(await mail.text()).toContain('<p>mail|ada|/dashboard</p>');
						} finally {
							await booted.application.stop({ reason: 'TEST' });
						}
					}
				} finally {
					await server.server.stop(true);
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		}),
	{ timeout: 180_000 },
);
