import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import {
	CORE_ABILITY_CHECKER_TOKEN,
	CORE_POLICY_GATE_TOKEN,
	CORE_POLICY_REGISTRY_TOKEN,
} from '#bootstrap/config';
import type { AppModule, ModuleServices } from '#bootstrap/contracts';
import type { RecordPolicyContext } from '#bootstrap/persistenceContracts';
import { getRouteInventory } from '#bootstrap/routeCompiler';
import {
	type Context,
	defineRoutes,
	get,
	group,
	post,
	put,
	redirect,
	resource,
	view,
} from '#bootstrap/routes';
import type { AbilityChecker } from '#core/auth/abilityChecker';
import type { AuthUser } from '#core/auth/authContext';
import { absentAuth, authenticatedAuth } from '#core/auth/authOutcome';
import { Policy, PolicyGate } from '#core/auth/policy';
import { createTokenAbilityChecker } from '#core/auth/tokenAbilityChecker';
import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { createServiceToken } from '#core/contracts/token';
import { defineModel, field } from '#core/database/modelAuthoring';
import { HttpError, NotFoundError, ValidationError } from '#core/errors/http';
import { FormRequest, QueryFormRequest } from '#core/http/formRequest';
import type { Middleware } from '#core/http/middleware';
import { defineJsonResource } from '#core/http/resources';
import { WebFormRequest } from '#core/http/webFormRequest';
import { runWithLogger } from '#core/logging/logger';
import { generateOpenApiSpec } from '#core/openapi/generator';
import { rule } from '#core/validation/rules';
import { CORE_VIEW_RENDERER_TOKEN } from '#core/view/tokens';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { pageResponses } from '../../src/bootstrap/viewProvider';
import { ServiceContainer } from '../../src/core/contracts/container';
import { withBoundDatabase } from '../helpers/boundTableHarness';
import { moduleRoutes } from '../helpers/compileRoutes';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';
import { inProcess } from '../helpers/openServer';

import { createMockDependencies } from './testHelpers';

class Task extends defineModel({
	table: 'tasks',
	fields: {
		id: field.number(),
		title: field.string(),
		secret: field.string(),
		workspace_id: field.number(),
	},
}) {
	static $fillable = ['title'] as const;
	static $timestamps = false;
}

/** The same rows, named by a string: a parent with a string key. */
class Board extends defineModel({
	table: 'tasks',
	primaryKey: 'title',
	fields: { title: field.string() },
}) {}

const journal: string[] = [];

class StoreTask extends FormRequest.rules({ title: [rule.required(), rule.string()] }) {
	override authorize() {
		journal.push('validate');

		return true;
	}
}

class Search extends QueryFormRequest<{ term: string }> {
	protected override parseQuery(request?: Request) {
		return { term: new URL(request?.url ?? 'http://x').searchParams.get('term') ?? '' };
	}
}

const taskResource = defineJsonResource<Task>()({
	title: {
		schema: { type: 'string' },
		read: (task) => {
			const title = task.get('title');

			if (title === 'unreadable') {
				throw new Error('reader failed');
			}

			// A reader still has the request's workspace and database scope.
			journal.push(`read ${currentWorkspace()?.id}`);
			Task.query();

			return title;
		},
	},
});

const LABEL = createServiceToken<{ label: string }>('test.label');

let constructed = 0;

class TaskController {
	constructor(private readonly services: ModuleServices) {
		constructed += 1;
	}

	index({ page }: Context) {
		return Task.query().paginate(page);
	}
	async store({ input }: Context<{ input: typeof StoreTask }>) {
		journal.push('handler');

		return Task.create(input);
	}
	show({ record }: Context<{ record: Task }>) {
		journal.push('handler');

		return record;
	}
	update({ record, input }: Context<{ record: Task; input: typeof StoreTask }>) {
		return record.update(input);
	}
	async destroy({ record }: Context<{ record: Task }>) {
		await record.delete();
	}
	label() {
		return { label: this.services.resolve(LABEL).label };
	}
}

class TaskPolicy extends Policy {
	override viewAny(_user: AuthUser) {
		return true;
	}
	override create(_user: AuthUser) {
		return true;
	}
	override view(user: AuthUser, _task: Task, _context: RecordPolicyContext) {
		journal.push('policy');

		if (user.id === 3) {
			throw new Error('policy failed');
		}

		return user.id === 1;
	}
	override update(user: AuthUser) {
		journal.push('policy');

		return user.id === 1;
	}
	override delete(user: AuthUser) {
		return user.id === 1;
	}
}

class NotePolicy extends Policy {
	override create() {
		return true;
	}
	override update() {
		return true;
	}
	plain() {
		return true;
	}
	count() {
		return true;
	}
	override viewAny() {
		return true;
	}
	override view() {
		return true;
	}
}

interface Harness {
	request(path: string, user?: number, init?: RequestInit): Promise<Response>;
	json(path: string, user: number, method: string, body: unknown): Promise<Response>;
	routes: ReturnType<typeof moduleRoutes>;
	transactions: string[];
	statements: string[];
	inventory: ReturnType<typeof getRouteInventory>;
}

/** What `work` wrote to the logger of the request. */
async function loggedBy(work: () => Promise<void>): Promise<string> {
	const lines: string[] = [];

	const record = (message: string, context?: object) =>
		lines.push(`${message} ${Bun.inspect(context)}`);

	await runWithLogger({ debug: record, info: record, warn: record, error: record }, work);

	return lines.join('\n');
}

async function serve(
	routes: AppModule['routes'],
	work: (harness: Harness) => Promise<void>,
	// `onLock` is what another writer stores before the row is locked.
	rows: { title: string; onLock?: string } = { title: 'First' },
	{
		cache = new CacheRepository(new SimpleCache(60_000, 100)),
		notes = new NotePolicy(),
		registry = false,
		verification = false,
		etags = true,
		workspaces = true,
		surface = 'api' as 'api' | 'web',
		checker = { tokenCan: () => true, requireAbility: () => undefined } as AbilityChecker,
	} = {},
): Promise<void> {
	const container = new ServiceContainer();

	const transactions: string[] = [];

	const statements: string[] = [];

	journal.length = 0;
	const gate = new PolicyGate({ tasks: new TaskPolicy(), notes });

	container.set(CORE_POLICY_GATE_TOKEN, gate);

	if (registry) {
		container.set(CORE_POLICY_REGISTRY_TOKEN, gate);
	}

	container.set(CORE_ABILITY_CHECKER_TOKEN, checker);
	container.set(LABEL, { label: 'from the application' });

	await withBoundDatabase(
		{
			definition: {
				main: UNOPENED_POSTGRES,
				models: [Task, Board],
			},
			connection: {
				async unsafe() {
					throw new Error('Unscoped SQL');
				},
				async begin(transaction) {
					try {
						const result = await transaction({
							async unsafe<T>(text: string, params: readonly unknown[] = []) {
								statements.push(text);

								if (rows.onLock && /FOR UPDATE/.test(text)) {
									rows.title = rows.onLock;
								}

								const row = { id: 1, title: rows.title, secret: 'hidden', workspace_id: 1 };

								if (params[0] === 'unreadable') {
									throw new Error('The lookup failed');
								}

								if (/count\(/i.test(text)) {
									return [{ count: 1 }] as T[];
								}

								if (text.startsWith('INSERT')) {
									return [{ ...row, id: 2, title: params[0] }] as T[];
								}

								return (params[0] === 99 ? [] : [row]) as T[];
							},
						});

						transactions.push('commit');

						return result;
					} catch (error) {
						transactions.push('rollback');
						throw error;
					}
				},
			},
		},
		async (_database, invoke) => {
			const dependencies = createMockDependencies(
				container,
				cache,
				undefined,
				(envelope, execute) =>
					invoke((database, policy) => execute({ database, policy }), envelope),
				{
					workspaces,
					features: {
						sessionEnabled: false,
						etagEnabled: etags,
						emailVerificationRequired: verification,
						viewsEnabled: false,
					},
					metadata: () => {
						let claimed: readonly string[] = [];

						/** What only a role above member holds. */
						let elevated: readonly string[] = [];

						let membership: 'member' | 'owner' = 'member';

						return {
							authenticate: async (request) => {
								claimed = (request.headers.get('x-test-abilities') ?? '').split(',');
								membership = request.headers.has('x-test-owner') ? 'owner' : 'member';
								elevated = request.headers.get('x-test-elevated')?.split(',') ?? [];

								const id = Number(request.headers.get('x-test-user'));

								return id
									? authenticatedAuth(
											{
												id,
												role: request.headers.get('x-test-role') ?? 'member',
												authVersion: Number(request.headers.get('x-test-version') ?? 0),
												isActive: true,
												...(request.headers.has('x-test-verified')
													? { emailVerifiedAt: new Date() }
													: {}),
												...(request.headers.has('x-test-mfa') ? { mfaEnabled: true } : {}),
												abilities: claimed,
												...(request.headers.has('x-test-token')
													? { tokenId: Number(request.headers.get('x-test-token')) }
													: {}),
											},
											request.headers.get('x-test-source') === 'basic' ? 'basic' : 'session',
										)
									: absentAuth;
							},
							memberships: async () => [{ workspace_id: 1, role: membership }],
							workspaceAbilities: (role) =>
								role === 'member' ? claimed : [...claimed, ...elevated],
							workspace: async (id) => ({ id, slug: `workspace-${id}` }),
						};
					},
				},
			);

			const compiled =
				surface === 'api'
					? moduleRoutes(dependencies, { modules: [{ name: 'application', routes }] })
					: moduleRoutes(dependencies, {
							surfaces: ['web'],
							modules: [{ name: 'application', webRoutes: routes }],
						});

			const prefix = surface === 'api' ? '/api/v1' : '';

			const handle = inProcess({
				routes: compiled,
				env: { FRONTEND_MODE: 'api' },
			});

			const request = (path: string, user = 1, init: RequestInit = {}) => {
				const headers = new Headers(init.headers);

				if (user) {
					headers.set('x-test-user', String(user));
				}

				return handle(new Request(`https://example.test${prefix}${path}`, { ...init, headers }));
			};

			await work({
				request,
				json: (path, user, method, body) =>
					request(path, user, {
						method,
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body),
					}),
				routes: compiled,
				transactions,
				statements,
				inventory: getRouteInventory(compiled),
			});
		},
	);
}

const tasks = () =>
	defineRoutes({
		tasks: resource('/tasks', TaskController, {
			model: Task,
			input: { store: StoreTask, update: StoreTask },
			output: taskResource,
		}),
		label: get('/label', [TaskController, 'label'], { auth: 'required' }),
	});

describe('declared routes at runtime', () => {
	test('admits, authenticates, authorizes and binds before it validates, then serializes', async () => {
		await serve(tasks(), async ({ json, statements }) => {
			const invalid = { title: 7 };

			expect((await json('/tasks/1', 0, 'PUT', invalid)).status).toBe(401);
			expect(statements.filter((text) => !text.includes('set_config'))).toEqual([]);
			// Neither a denied caller nor a missing record learns whether the input was valid.
			expect((await json('/tasks/1', 2, 'PUT', invalid)).status).toBe(404);
			expect((await json('/tasks/99', 1, 'PUT', invalid)).status).toBe(404);
			expect(journal).not.toContain('validate');

			journal.length = 0;
			expect((await json('/tasks/1', 1, 'PUT', invalid)).status).toBe(422);
			expect(journal).toEqual(['policy', 'validate']);

			journal.length = 0;
			const created = await json('/tasks', 1, 'POST', { title: 'New', secret: 'no' });

			expect(created.status).toBe(201);
			expect(await created.json()).toEqual({ title: 'New' });
			expect(journal).toEqual(['validate', 'handler', 'read 1']);
		});
	});

	test('binds a record for any visitor where the route says policy: false', async () => {
		const open = defineRoutes({
			shown: get('/open/:id', ({ record }) => ({ title: String(record.get('title')) }), {
				model: Task,
				policy: false,
			}),
		});

		await serve(open, async ({ json, inventory }) => {
			expect(inventory[0]?.record?.model).toMatchObject({ action: 'view', open: true });

			// The same record is a 404 to this caller where the policy is asked.
			const shown = await json('/open/1', 0, 'GET', undefined);

			expect(shown.status).toBe(200);
			expect(await shown.json()).toEqual({ title: expect.any(String) });
			expect((await json('/open/99', 0, 'GET', undefined)).status).toBe(404);
			expect(journal).not.toContain('policy');
		});
	});

	test('sends a record, a page and an empty result through the declared output', async () => {
		constructed = 0;
		await serve(tasks(), async ({ request }) => {
			const shown = await request('/tasks/1');

			expect(await shown.json()).toEqual({ title: 'First' });
			expect(await (await request('/tasks?per_page=1')).json()).toEqual({
				data: [{ title: 'First' }],
				meta: { page: 1, per_page: 1, total: 1, last_page: 1 },
			});
			expect((await request('/tasks?per_page=0')).status).toBe(400);

			// A write is checked when the client sends If-Match.
			expect(
				(await request('/tasks/1', 1, { method: 'DELETE', headers: { 'if-match': '"stale"' } }))
					.status,
			).toBe(412);

			const deleted = await request('/tasks/1', 1, { method: 'DELETE' });

			expect(deleted.status).toBe(204);
			expect(await deleted.text()).toBe('');
			expect(await (await request('/label')).json()).toEqual({ label: 'from the application' });
			expect(constructed).toBe(1);
		});
	});

	test('refuses a model without a declared output, wherever it is nested, and rolls back', async () => {
		const leaks = defineRoutes({
			record: post('/record', () => Task.create({ title: 'a' })),
			list: post('/list', () => Task.query().get()),
			page: post('/page', ({ page }) => Task.query().paginate(page)),
			nested: post('/nested', async () => ({
				items: [{ task: await Task.create({ title: 'b' }) }],
			})),
			dates: get('/dates', () => ({ at: new Date(0), none: null, list: [1, 'a', true] })),
			cyclic: get('/cyclic', () => {
				const value: Record<string, unknown> = {};

				value.self = value;

				return value;
			}),
			callable: get('/callable', () => ({ work: () => 1 })),
			instance: get('/instance', () => new Map()),
		});

		await serve(leaks, async ({ request, transactions }) => {
			for (const name of ['record', 'list', 'page', 'nested']) {
				transactions.length = 0;
				const response = await request(`/${name}`, 1, { method: 'POST' });

				expect(response.status).toBe(500);
				expect(await response.text()).not.toContain('hidden');
				expect(transactions).toEqual(['rollback']);
			}

			for (const name of ['cyclic', 'callable', 'instance']) {
				expect((await request(`/${name}`)).status).toBe(500);
			}

			expect(await (await request('/dates')).json()).toEqual({
				at: '1970-01-01T00:00:00.000Z',
				none: null,
				list: [1, 'a', true],
			});
		});
	});

	test('ends every throwing step in the error boundary with its typed outcome', async () => {
		const failing = defineRoutes({
			handler: post('/handler', () => {
				throw new NotFoundError();
			}),
			reader: post('/reader', () => Task.create({ title: 'unreadable' }), {
				output: taskResource,
			}),
			one: get('/one', () => [], { output: taskResource }),
			list: get('/list', () => ({}), { output: [taskResource] }),
			paged: get('/paged', () => [], { output: taskResource, pagination: true }),
			unpaged: get('/unpaged', ({ page }) => Task.query().paginate(page), { output: taskResource }),
			absent: get('/absent', () => null, { output: taskResource }),
		});

		await serve(failing, async ({ request, transactions }) => {
			transactions.length = 0;
			expect((await request('/handler', 1, { method: 'POST' })).status).toBe(404);
			expect((await request('/reader', 1, { method: 'POST' })).status).toBe(500);
			expect(transactions).toEqual(['rollback', 'rollback']);

			for (const name of ['one', 'list', 'paged', 'unpaged', 'absent']) {
				expect((await request(`/${name}`)).status).toBe(500);
			}
		});
	});

	test('passes responses through and applies the declared status, list and query', async () => {
		const values = defineRoutes({
			raw: get('/raw', () => new Response('raw', { status: 418 })),
			accepted: post('/accepted', () => ({ queued: true }), { status: 202 }),
			list: get('/list', () => Task.query().get(), { output: [taskResource], auth: 'required' }),
			search: get(
				'/search/:kind',
				({ query, params, user, workspace, request, database, authorize }) => ({
					term: query.term,
					kind: params.kind,
					user: user.id,
					workspace: workspace.id,
					method: request.method,
					scoped: Boolean(database && authorize),
				}),
				{ query: Search },
			),
			redirected: get('/redirected', () => redirect('/elsewhere')),
		});

		await serve(values, async ({ request }) => {
			expect((await request('/raw')).status).toBe(418);
			const accepted = await request('/accepted', 1, { method: 'POST' });

			expect(accepted.status).toBe(202);
			expect(await accepted.json()).toEqual({ queued: true });
			expect(await (await request('/list')).json()).toEqual([{ title: 'First' }]);
			expect(await (await request('/search/open?term=ada')).json()).toEqual({
				term: 'ada',
				kind: 'open',
				user: 1,
				workspace: 1,
				method: 'GET',
				scoped: true,
			});
			const redirected = await request('/redirected');

			expect(redirected.status).toBe(303);
			expect(redirected.headers.get('location')).toBe('/elsewhere');
		});
	});

	test('keeps a cached read per user, workspace and URL, with tags and ETags', async () => {
		let loads = 0;

		const rows = { title: 'First' };

		const cached = defineRoutes({
			stats: get('/stats', ({ user }) => ({ loads: ++loads, user: user.id }), {
				cache: { tags: ['tasks'] },
			}),
			task: get('/tasks/:id', ({ record }) => record, {
				auth: 'required',
				model: Task,
				policy: { resource: 'tasks', action: 'view' },
				output: taskResource,
				cache: { tags: (params) => [`task:${params.id}`] },
			}),
			untagged: get('/untagged', () => ({ loads: ++loads }), { cache: {} }),
			response: get('/response', () => new Response('x'), { cache: {} }),
		});

		await serve(
			cached,
			async ({ request }) => {
				const read = async (path: string, user = 1) => (await request(path, user)).json();

				expect(await read('/stats')).toEqual({ loads: 1, user: 1 });
				expect(await read('/stats')).toEqual({ loads: 1, user: 1 });
				expect(await read('/stats', 2)).toEqual({ loads: 2, user: 2 });
				expect(await read('/stats?page=2')).toEqual({ loads: 3, user: 1 });
				expect(await read('/untagged')).toEqual({ loads: 4 });

				const first = await request('/stats');

				const etag = first.headers.get('etag') ?? '';

				expect(etag).not.toBe('');
				const again = await request('/stats', 1, { headers: { 'if-none-match': etag } });

				expect(again.status).toBe(304);
				expect(await read('/tasks/1')).toEqual({ title: 'First' });
				rows.title = 'Changed';
				expect(await read('/tasks/1')).toEqual({ title: 'First' });
				// The policy still runs before a stored response is served.
				expect((await request('/tasks/1', 2)).status).toBe(404);
				expect((await request('/response')).status).toBe(500);
			},
			rows,
		);
	});

	test('serves a stored response only for the same workspace role and API token', async () => {
		let loads = 0;

		const routes = defineRoutes({
			stats: get('/stats', () => ({ loads: ++loads }), { cache: {}, tokenAbility: 'stats:read' }),
		});

		await serve(routes, async ({ request }) => {
			const read = async (headers: Record<string, string>) =>
				(
					await request('/stats', 1, {
						headers: { 'x-test-abilities': 'stats:read', ...headers },
					})
				).json();

			// The abilities stay the same: only the role in the workspace and the token differ.
			expect(await read({ 'x-test-owner': '1' })).toEqual({ loads: 1 });
			expect(await read({})).toEqual({ loads: 2 });
			expect(await read({ 'x-test-owner': '1' })).toEqual({ loads: 1 });
			expect(await read({ 'x-test-token': '1' })).toEqual({ loads: 3 });
			expect(await read({ 'x-test-token': '2' })).toEqual({ loads: 4 });
			expect(await read({ 'x-test-token': '1' })).toEqual({ loads: 3 });

			// An owner is in force as an owner only with a verified address and a second factor.
			const owner = { 'x-test-owner': '1', 'x-test-verified': '1' };

			expect(await read({ ...owner, 'x-test-mfa': '1' })).toEqual({ loads: 5 });
			expect(await read(owner)).toEqual({ loads: 1 });
		});
	});

	test('serves a stored response only for the same output, role and credential version', async () => {
		let loads = 0;

		const cache = new CacheRepository(new SimpleCache(60_000, 100));

		const counter = defineJsonResource<{ loads: number }>()({
			loads: { schema: { type: 'integer' }, read: (value) => value.loads },
		});

		const narrower = defineJsonResource<{ loads: number }>()({
			count: { schema: { type: 'integer' }, read: (value) => value.loads },
		});

		const stats = (output: typeof counter | typeof narrower) =>
			defineRoutes({ stats: get('/stats', () => ({ loads: ++loads }), { output, cache: {} }) });

		await serve(
			stats(counter),
			async ({ request }) => {
				const read = async (headers: Record<string, string> = {}) =>
					(await request('/stats', 1, { headers })).json();

				expect(await read()).toEqual({ loads: 1 });
				expect(await read()).toEqual({ loads: 1 });
				expect(await read({ 'x-test-role': 'admin' })).toEqual({ loads: 2 });
				expect(await read({ 'x-test-version': '1' })).toEqual({ loads: 3 });
			},
			undefined,
			// A platform role reaches the handler only without workspaces.
			{ cache, workspaces: false },
		);
		// A deployment that changes the output never serves the fields it removed.
		await serve(
			stats(narrower),
			async ({ request }) => {
				expect(await (await request('/stats')).json()).toEqual({ count: 4 });
			},
			undefined,
			{ cache },
		);
	});

	test('documents the operation from the declaration and carries it in the inventory', async () => {
		const routes = defineRoutes({
			tasks: resource('/tasks', TaskController, {
				model: Task,
				input: { store: StoreTask, update: StoreTask },
				output: taskResource,
				actions: { index: { pagination: false } },
			}),
			reports: group(
				{ prefix: '/reports', auth: 'verified' },
				{
					show: get('/:year', () => [], { output: [taskResource] }),
					purge: post('/purge', () => undefined, { status: 202, summary: 'Purge reports' }),
				},
			),
			categories: post('/categories', () => ({}), { openApi: { deprecated: true } }),
		});

		await serve(routes, async ({ routes: compiled }) => {
			const inventory = getRouteInventory(compiled);

			const { paths } = generateOpenApiSpec(inventory);

			const operation = (path: string, method: string) =>
				(paths[`/api/v1${path}`] as Record<string, Record<string, unknown>>)[method];

			expect(operation('/tasks', 'get')).toMatchObject({
				summary: 'tasks: index',
				responses: { 200: { content: { 'application/json': { schema: { type: 'array' } } } } },
			});
			expect(operation('/tasks', 'post')).toMatchObject({
				summary: 'tasks: store',
				requestBody: {
					content: { 'application/json': { schema: { required: ['title'] } } },
				},
				responses: { 201: {}, 422: {} },
			});
			expect(operation('/tasks/{id}', 'delete')).toMatchObject({
				summary: 'tasks: destroy',
				responses: { 204: {} },
			});
			expect(operation('/tasks/{id}', 'put')?.summary).toBe('tasks: update');
			expect(operation('/reports/{year}', 'get')?.summary).toBe('reports: show');
			expect(operation('/reports/purge', 'post')).toMatchObject({
				summary: 'Purge reports',
				responses: { 202: {} },
			});
			expect(operation('/categories', 'post')).toMatchObject({
				summary: 'categories',
				deprecated: true,
			});

			const store = inventory.find((route) => route.record?.declared?.name === 'api.tasks.store');

			expect(store?.record?.declared).toMatchObject({
				action: 'TaskController.store',
				input: { class: 'StoreTask' },
				output: { properties: { title: { type: 'string' } } },
			});
			expect(store?.record?.declared?.source).toContain('declaredRouteRuntime.test.ts:');
			expect(
				inventory
					.filter((route) => route.record?.declared?.name === 'api.tasks.show')
					.map((r) => r.method),
			).toEqual(['GET', 'HEAD']);
		});
	});

	test('renders views and redirects on the web surface and refuses plain data there', async () => {
		const container = new ServiceContainer();

		const dependencies = createMockDependencies(container);

		container.set(
			CORE_VIEW_RENDERER_TOKEN,
			pageResponses(async (page, data) => {
				if (page === Broken) {
					throw new Error('template failed');
				}

				return `${(page as { name: string }).name} ${JSON.stringify(data)}`;
			}),
		);

		function Home(_props: { name: string }) {
			return null;
		}

		function Broken() {
			return null;
		}

		class Pages {
			home({ visitor }: Context) {
				return view(Home, { name: visitor?.name ?? 'guest' }, { layout: false, status: 201 });
			}
			broken() {
				return view(Broken, {});
			}
			data() {
				return { plain: true };
			}
			done({ url }: Context) {
				return redirect(url('home'), 302);
			}
			nothing() {}
		}

		const web = defineRoutes({
			home: get('/', [Pages, 'home']),
			broken: get('/broken', [Pages, 'broken']),
			data: get('/data', [Pages, 'data']),
			done: get('/done', [Pages, 'done']),
			nothing: get('/nothing', [Pages, 'nothing']),
		});

		const handle = inProcess({
			routes: moduleRoutes(dependencies, {
				surfaces: ['web'],
				modules: [{ name: 'application', webRoutes: web }],
			}),
			env: { FRONTEND_MODE: 'react' },
		});

		const request = (path: string) => handle(new Request(`https://example.test${path}`));

		const home = await request('/');

		expect(home.status).toBe(201);
		expect(await home.text()).toBe('Home {"name":"guest"}');
		expect((await request('/done')).headers.get('location')).toBe('/');
		expect((await request('/nothing')).status).toBe(500);
		expect((await request('/broken')).status).toBe(500);
		const log = await loggedBy(async () => {
			expect((await request('/data')).status).toBe(500);
		});

		expect(log).toContain('is a web route: return view(), redirect() or a Response.');
		expect(log).toContain('TypeError: Route');
	});

	// The pattern the guide shows for an invalid post.
	test('shows a form again with what was submitted when a web handler validates it', async () => {
		const container = new ServiceContainer();

		const dependencies = createMockDependencies(container);

		container.set(
			CORE_VIEW_RENDERER_TOKEN,
			pageResponses(
				async (page, data) => `${(page as { name: string }).name} ${JSON.stringify(data)}`,
			),
		);

		function Create(_props: { values: Record<string, unknown>; errors: unknown }) {
			return null;
		}

		class Form extends WebFormRequest.rules({ title: [rule.required(), rule.string()] }) {}

		const web = defineRoutes({
			store: post(
				'/tasks',
				async ({ request }) => {
					const values = Object.fromEntries(await request.clone().formData());

					try {
						await new Form().validate(request);

						return redirect('/tasks');
					} catch (error) {
						if (!(error instanceof ValidationError)) {
							throw error;
						}

						return view(Create, { values, errors: error.details }, { layout: false, status: 422 });
					}
				},
				{ csrf: 'exempt' },
			),
		});

		const handle = inProcess({
			routes: moduleRoutes(dependencies, {
				surfaces: ['web'],
				modules: [{ name: 'application', webRoutes: web }],
			}),
			env: { FRONTEND_MODE: 'react' },
		});

		const response = await handle(
			new Request('https://example.test/tasks', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: 'title=&note=kept',
			}),
		);

		expect(response.status).toBe(422);
		const page = await response.text();

		expect(page).toContain('"note":"kept"');
		expect(page).toContain('"errors":{"title":');
	});

	test('denies anonymous and unverified callers of a nested verified group before the handler', async () => {
		let handled = 0;

		const routes = defineRoutes({
			staff: group(
				{ auth: 'required' },
				{
					reports: group(
						{ prefix: '/reports', auth: 'verified' },
						{ show: get('/', () => ({ handled: ++handled })) },
					),
				},
			),
		});

		await serve(
			routes,
			async ({ request }) => {
				expect((await request('/reports', 0)).status).toBe(401);
				expect((await request('/reports', 5)).status).toBe(403);
				expect(handled).toBe(0);

				const verified = await request('/reports', 5, { headers: { 'x-test-verified': '1' } });

				expect(verified.status).toBe(200);
				expect(handled).toBe(1);
			},
			undefined,
			{ verification: true },
		);
	});

	test('runs the middleware of every group around the route own middleware', async () => {
		const ran: string[] = [];

		const mark =
			(name: string): Middleware =>
			(_request, next) => {
				ran.push(name);

				return next();
			};

		const routes = defineRoutes({
			g: group(
				{ middleware: [mark('outer')] },
				{ x: get('/x', () => ({}), { auth: 'required', middleware: [mark('own')] }) },
			),
		});

		await serve(routes, async ({ request }) => {
			expect((await request('/x')).status).toBe(200);
			expect(ran).toEqual(['outer', 'own']);
		});
	});

	test.each<[string, () => unknown]>([
		['toJSON on a plain object', () => ({ a: 1, toJSON: () => ({ secret: 1 }) })],
		[
			'hidden toJSON',
			() => Object.defineProperty({ a: 1 }, 'toJSON', { value: () => ({ secret: 1 }) }),
		],
		['toJSON on a list', () => Object.assign([1], { toJSON: () => ({ secret: 1 }) })],
		['a date with its own toJSON', () => Object.assign(new Date(0), { toJSON: () => 'secret' })],
		[
			'a date subclass',
			() =>
				new (class extends Date {
					override toJSON() {
						return 'secret';
					}
				})(),
		],
		['a model in serialized output', () => Task.create({ title: 'smuggle' })],
	])('never sends what %s would add', async (_case, value) => {
		const smuggle = defineJsonResource<Task>()({
			title: {
				schema: { type: 'object' },
				// A reviver returns `any`, which is how a model slips past the declared type.
				read: (task) => JSON.parse('0', () => ({ task })),
			},
		});

		const routes = defineRoutes({
			x:
				_case === 'a model in serialized output'
					? post('/x', value, { output: smuggle })
					: post('/x', value),
		});

		await serve(routes, async ({ request }) => {
			const response = await request('/x', 1, { method: 'POST' });

			expect(response.status).toBe(500);
			expect(await response.text()).not.toContain('secret');
		});
	});

	test('refuses nothing returned where a body is promised, and keeps a bare 204', async () => {
		const routes = defineRoutes({
			bare: post('/bare', () => {}),
			empty: post('/empty', () => {}, { status: 204 }),
			declared: post('/declared', () => {}, { output: taskResource }),
			created: post('/created', () => {}, { status: 201 }),
		});

		await serve(routes, async ({ request }) => {
			const post = async (name: string) =>
				(await request(`/${name}`, 1, { method: 'POST' })).status;

			expect(await post('bare')).toBe(204);
			expect(await post('empty')).toBe(204);
			expect(await post('declared')).toBe(500);
			expect(await post('created')).toBe(500);
		});
	});

	test('answers 401 when a public route reads the user, and 403 when authorize denies', async () => {
		const routes = defineRoutes({
			user: get('/user', ({ user }) => ({ id: user.id })),
			visitor: get('/visitor', ({ visitor }) => ({ id: visitor?.id ?? null })),
			write: post('/write', async ({ authorize }) => {
				await authorize('tasks', 'delete', await Task.create({ title: 'x' }));

				return { done: true };
			}),
			create: post('/create', async ({ authorize }) => {
				await authorize('tasks', 'create');

				return { done: true };
			}),
		});

		await serve(routes, async ({ request }) => {
			expect((await request('/write', 2, { method: 'POST' })).status).toBe(403);
			expect((await request('/write', 1, { method: 'POST' })).status).toBe(200);
			expect((await request('/create', 2, { method: 'POST' })).status).toBe(200);
			expect((await request('/user', 0)).status).toBe(401);
			expect(await (await request('/visitor', 0)).json()).toEqual({ id: null });
		});
	});

	test('fails the boot when a controller cannot be constructed', () => {
		const boot = (controller: typeof Broken) => () =>
			moduleRoutes(createMockDependencies(new ServiceContainer()), {
				modules: [
					{ name: 'application', routes: defineRoutes({ x: get('/x', [controller, 'show']) }) },
				],
			});

		class Broken {
			constructor() {
				throw new Error('constructor failed');
			}
			show() {
				return {};
			}
		}

		expect(boot(Broken)).toThrow(
			'Route "api.x": Broken could not be constructed: constructor failed',
		);

		class Eager {
			readonly tasks = Task.query();
			show() {
				return {};
			}
		}

		expect(boot(Eager)).toThrow('Route "api.x": Eager could not be constructed:');
	});

	test('keeps the rules a declaration was given', () => {
		const middleware: Middleware[] = [];

		const actions = { index: { signed: true } };

		const rule = { auth: 'required' as 'required' | 'guest', middleware };

		const routes = defineRoutes({
			x: group(rule, { y: get('/x', () => ({})) }),
			t: resource('/tasks', TaskController, {
				model: Task,
				input: { store: StoreTask, update: StoreTask },
				actions,
				only: ['index'],
			}),
		});

		rule.auth = 'guest';
		actions.index.signed = false;

		const container = new ServiceContainer();

		const mocked = createMockDependencies(container);

		container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({}));
		container.set(CORE_ABILITY_CHECKER_TOKEN, {
			requireAbility: () => undefined,
			tokenCan: () => true,
		});

		const inventory = getRouteInventory(
			moduleRoutes(mocked, {
				modules: [{ name: 'application', routes }],
			}),
		);

		expect(inventory.find((route) => route.path === '/api/v1/x')?.record).toMatchObject({
			auth: 'required',
		});
		expect(inventory.find((route) => route.path === '/api/v1/tasks')?.record?.signed).toEqual([]);
	});

	test('type checks a controller loaded before the routes that declare it', async () => {
		const folder = join(import.meta.dir, '../types/registry');

		const controller = await import(join(folder, 'controller.ts'));

		const web = await import(join(folder, 'web.ts'));

		expect(typeof controller.LinkController).toBe('function');
		expect(web.default.kind).toBe('routes');
	});

	test('binds a nested record only under a parent the visitor may view', async () => {
		const routes = defineRoutes({
			notes: resource('/tasks/:project/notes', TaskController, {
				model: Task,
				parent: { model: Task, column: 'workspace_id' },
				only: ['index', 'show'],
				output: taskResource,
			}),
		});

		await serve(routes, async ({ request, statements }) => {
			expect((await request('/tasks/1/notes/1', 1)).status).toBe(200);
			expect(statements.some((text) => /WHERE .*workspace_id.* = /.test(text))).toBeTrue();
			expect((await request('/tasks/1/notes', 1)).status).toBe(200);
			// The notes policy allows everyone: only the parent keeps the second user out.
			expect((await request('/tasks/1/notes/1', 2)).status).toBe(404);
			expect((await request('/tasks/1/notes', 2)).status).toBe(404);
			expect((await request('/tasks/99/notes/1', 1)).status).toBe(404);
			expect((await request('/tasks/nope/notes/1', 1)).status).toBe(404);
			// Only a denial hides the record: a policy that fails is an error.
			expect((await request('/tasks/1/notes/1', 3)).status).toBe(500);
		});
	});

	for (const surface of ['api', 'web'] as const) {
		test(`a segment that can be no key names no record on the ${surface} surface`, async () => {
			const show = () => new Response('shown');

			const access = { model: Task, policy: { resource: 'tasks', action: 'view' } };

			class Notes {
				show() {
					return new Response('shown');
				}
				index() {
					return new Response('listed');
				}
			}

			const routes = defineRoutes({
				numbered: get('/numbered/:id', show, access),
				named: get('/named/:id', show, { ...access, key: 'title' }),
				notes: resource('/tasks/:project/notes', Notes, {
					model: Task,
					parent: { model: Task, column: 'workspace_id' },
					only: ['index', 'show'],
				}),
				boards: resource('/boards/:board/notes', Notes, {
					model: Task,
					parent: { model: Board, column: 'title' },
					only: ['index'],
				}),
			});

			await serve(
				routes,
				async ({ request, statements }) => {
					const reads = () => statements.filter((text) => /FROM "?tasks/i.test(text));

					for (const path of [
						'/numbered/abc',
						'/numbered/1.5',
						'/numbered/0',
						'/numbered/%20',
						'/named/%20',
						'/named/a%00b',
						'/tasks/abc/notes',
						'/tasks/abc/notes/1',
						'/boards/%20/notes',
					]) {
						expect([path, (await request(path)).status]).toEqual([path, 404]);
					}

					expect(reads()).toEqual([]);

					// A malformed member under a good parent reaches no lookup either.
					expect((await request('/tasks/1/notes/abc')).status).toBe(404);
					expect(reads()).toEqual([]);

					for (const path of ['/numbered/1', '/named/First', '/tasks/1/notes/1']) {
						expect([path, (await request(path)).status]).toEqual([path, 200]);
					}

					expect(reads().length).toBeGreaterThan(0);

					// Only a refusal of the value itself means that no record has it.
					expect((await request('/named/unreadable')).status).toBe(500);
				},
				undefined,
				{ surface },
			);
		});
	}

	test('binds a parent that has a string key on a collection route', async () => {
		const routes = defineRoutes({
			notes: resource('/tasks/:board/notes', TaskController, {
				model: Task,
				parent: { model: Board, column: 'title' },
				only: ['index'],
				output: taskResource,
			}),
		});

		await serve(routes, async ({ request }) => {
			expect((await request('/tasks/first/notes', 1)).status).toBe(200);
			expect((await request('/tasks/first/notes', 2)).status).toBe(404);
		});
	});

	test('stores a response per credential source and abilities', async () => {
		let loads = 0;

		const routes = defineRoutes({
			stats: get('/stats', () => ({ loads: ++loads }), { cache: {} }),
		});

		await serve(routes, async ({ request }) => {
			const read = async (headers: Record<string, string> = {}) =>
				(await request('/stats', 1, { headers })).json();

			expect(await read()).toEqual({ loads: 1 });
			expect(await read({ 'x-test-abilities': 'a' })).toEqual({ loads: 2 });
			expect(await read({ 'x-test-source': 'basic' })).toEqual({ loads: 3 });
			expect(await read()).toEqual({ loads: 1 });
		});
	});

	test('returns params as data, and asks the policy method named by an extra route', async () => {
		class Extra extends TaskController {
			publish({ record }: Context<{ record: Task }>) {
				return record;
			}
		}

		const routes = defineRoutes({
			echo: get('/echo/:slug', ({ params }) => params),
			tasks: resource('/tasks', Extra, {
				model: Task,
				input: { store: StoreTask, update: StoreTask },
				output: taskResource,
				only: ['show'],
				routes: {
					publish: post('/:id/publish', 'publish'),
					replace: put('/:id/replace', 'publish'),
				},
			}),
		});

		await serve(routes, async ({ request }) => {
			expect(await (await request('/echo/a')).json()).toEqual({ slug: 'a' });
			// The policy has no "publish" method, so no one may, although everyone here may view.
			expect((await request('/tasks/1/publish', 1, { method: 'POST' })).status).toBe(404);
		});
	});

	test('checks If-Match on any write to a bound record, and sends the record of a member', async () => {
		const routes = defineRoutes({
			touch: post('/tasks/:id/touch', () => {}, {
				model: Task,
				policy: { resource: 'tasks', action: 'view' },
			}),
			notes: resource('/tasks/:note/notes', TaskController, {
				model: Task,
				parent: { model: Task, column: 'workspace_id', policy: 'notes' },
				key: 'title',
				only: ['show'],
				output: taskResource,
				routes: {
					pin: post('/:id/pin', 'show', { requireIfMatch: true }),
					count: get('/count', 'label'),
				},
			}),
		});

		await serve(routes, async ({ request, statements }) => {
			const stale = { method: 'POST', headers: { 'if-match': '"stale"' } };

			expect((await request('/tasks/1/touch', 1, stale)).status).toBe(412);
			expect((await request('/tasks/1/touch', 1, { method: 'POST' })).status).toBe(204);
			const shown = await request('/tasks/1/notes/First');

			expect(await shown.json()).toEqual({ title: 'First' });
			expect(shown.headers.get('etag')).not.toBeNull();
			expect(
				statements.some((text) => /WHERE .*"title" = .*"workspace_id" = /.test(text)),
			).toBeTrue();
			expect((await request('/tasks/1/notes/First/pin', 1, { method: 'POST' })).status).toBe(404);
			// A collection route of the resource sends no record.
			expect(await (await request('/tasks/1/notes/count')).json()).toEqual({
				label: 'from the application',
			});
		});
	});

	test('binds `:id` on a member route, demands If-Match of its writes and sends its record', async () => {
		class Extra extends TaskController {
			file({ record }: Context<{ record: Task }>) {
				return record;
			}
		}

		const routes = defineRoutes({
			tasks: resource('/tasks', Extra, {
				model: Task,
				policy: 'notes',
				input: { store: StoreTask, update: StoreTask },
				output: taskResource,
				requireIfMatch: true,
				only: ['show'],
				routes: {
					file: get('/:id/files/:file', 'file'),
					touch: post('/:id/touch', 'file'),
				},
			}),
		});

		class Policies extends NotePolicy {
			file() {
				return true;
			}
			touch() {
				return true;
			}
		}

		await serve(
			routes,
			async ({ request }) => {
				// The second parameter names no record: 99 is one the database does not have.
				const file = await request('/tasks/1/files/99');

				expect(await file.json()).toEqual({ title: 'First' });
				expect((await request('/tasks/1/touch', 1, { method: 'POST' })).status).toBe(412);
			},
			undefined,
			{ notes: new Policies() },
		);
	});

	test.each([true, false])(
		'sends the tag `show` would with what a write returns, unless ETags are off (%p)',
		async (etags) => {
			const routes = defineRoutes({
				tasks: resource('/tasks', TaskController, {
					model: Task,
					input: { store: StoreTask, update: StoreTask },
					output: taskResource,
					actions: { show: { etag: true } },
				}),
				copy: post('/copies', () => Task.find(1), {
					output: taskResource,
					etag: true,
					openApi: {
						responses: {
							200: { description: 'Copied', headers: { 'X-Copy': { schema: { type: 'string' } } } },
						},
					},
				}),
				silent: post('/silent', () => Task.find(1), { output: taskResource }),
				// `If-Match` alone makes `show` send the tag, so the writes do too.
				pins: resource('/pins', TaskController, {
					model: Task,
					policy: 'tasks',
					input: { store: StoreTask, update: StoreTask },
					output: taskResource,
					requireIfMatch: true,
					actions: { store: { etag: false } },
				}),
				// A read sends the tag of the record it names, whatever it returns.
				peek: get('/peek/:id', () => Task.create({ title: 'Other' }), {
					model: Task,
					policy: { resource: 'tasks', action: 'view' },
					output: taskResource,
					etag: true,
				}),
			});

			await serve(
				routes,
				async ({ request, json, inventory }) => {
					const shown = (await request('/tasks/1')).headers.get('etag');

					const stored = await json('/tasks', 1, 'POST', { title: 'New' });

					const updated = await json('/tasks/1', 1, 'PUT', { title: 'New' });

					const copied = await request('/copies', 1, { method: 'POST' });

					const silent = await request('/silent', 1, { method: 'POST' });

					const peeked = await request('/peek/1');

					const pinned = await json('/pins', 1, 'POST', { title: 'New' });

					const rewritten = await request('/pins/1', 1, {
						method: 'PUT',
						headers: { 'content-type': 'application/json', 'if-match': shown ?? '*' },
						body: JSON.stringify({ title: 'New' }),
					});

					expect([stored.status, updated.status, copied.status]).toEqual([201, 200, 200]);
					expect([peeked.status, pinned.status, rewritten.status]).toEqual([200, 201, 200]);
					expect(peeked.headers.get('etag')).toBe(shown);
					expect(rewritten.headers.get('etag')).toBe(shown);
					expect(pinned.headers.get('etag')).toBeNull();
					expect(stored.headers.get('cache-control')).toBe('private, no-store');
					expect(silent.headers.get('etag')).toBeNull();

					if (!etags) {
						for (const response of [stored, updated, copied]) {
							expect(response.headers.get('etag')).toBeNull();
						}

						return;
					}

					// The mock answers an update and a read with the same row, an insert with another.
					expect(updated.headers.get('etag')).toBe(shown);
					expect(copied.headers.get('etag')).toBe(shown);
					expect(stored.headers.get('etag')).toMatch(/^"/);
					expect(stored.headers.get('etag')).not.toBe(shown);

					const spec = generateOpenApiSpec(inventory);

					for (const [path, method, status] of [
						['/api/v1/tasks', 'post', '201'],
						['/api/v1/tasks/{id}', 'put', '200'],
						['/api/v1/copies', 'post', '200'],
					] as const) {
						const operation = Reflect.get(Object(spec.paths[path]), method);

						expect(operation.responses[status].headers).toHaveProperty('ETag');
					}

					// A header the author declared stays beside it.
					expect(
						Reflect.get(Object(spec.paths['/api/v1/copies']), 'post').responses[200].headers,
					).toHaveProperty('X-Copy');
				},
				undefined,
				{ etags },
			);
		},
	);

	test('answers every refusal of every kind of route with a message and its code', async () => {
		const routes = defineRoutes({
			tasks: resource('/tasks', TaskController, {
				model: Task,
				input: { store: StoreTask, update: StoreTask },
				output: taskResource,
				requireIfMatch: true,
			}),
			label: get('/label', [TaskController, 'label'], { auth: 'required' }),
			verified: get('/verified', () => ({}), { auth: 'verified' }),
			fails: get(
				'/fails/:status',
				({ request }) => {
					const status = Number(new URL(request.url).pathname.split('/').at(-1));

					throw status === 500 ? new Error('private') : new HttpError(status, `Refused ${status}`);
				},
				{ auth: 'required' },
			),
		});

		await serve(
			routes,
			async ({ request }) => {
				const json = (body: string, type = 'application/json') => ({
					method: 'POST',
					headers: { 'content-type': type },
					body,
				});

				const cases: [string, number, RequestInit, number, string][] = [
					['/label', 0, {}, 401, 'unauthorized'],
					['/verified', 1, {}, 403, 'email_unverified'],
					['/tasks/1', 2, {}, 404, 'not_found'],
					['/tasks/99', 1, {}, 404, 'not_found'],
					['/nowhere', 1, {}, 404, 'not_found'],
					['/label', 1, { method: 'DELETE' }, 405, 'method_not_allowed'],
					['/tasks/1', 1, { method: 'DELETE' }, 412, 'precondition_failed'],
					['/tasks', 1, json('{'), 400, 'bad_request'],
					['/tasks', 1, json('title', 'text/plain'), 415, 'unsupported_media_type'],
					// An API route reads no form unless its request class is a `WebFormRequest`.
					[
						'/tasks',
						1,
						json('title=a', 'application/x-www-form-urlencoded'),
						415,
						'unsupported_media_type',
					],
					['/tasks', 1, json('{}'), 422, 'validation_failed'],
					['/fails/409', 1, {}, 409, 'conflict'],
					['/fails/423', 1, {}, 423, 'password_confirmation_required'],
					['/fails/429', 1, {}, 429, 'too_many_requests'],
					['/fails/503', 1, {}, 503, 'service_unavailable'],
					['/fails/418', 1, {}, 418, 'request_failed'],
					['/fails/500', 1, {}, 500, 'internal_error'],
				];

				for (const [path, user, init, status, code] of cases) {
					const response = await request(path, user, init);

					const body = Object(await response.json());

					expect([path, response.status, body.code]).toEqual([path, status, code]);
					expect(typeof body.error).toBe('string');
					expect(Object.keys(body).filter((key) => key !== 'details')).toEqual(['error', 'code']);
				}
			},
			undefined,
			{ verification: true },
		);
	});

	for (const [row, onLock, title] of [
		['an unchanged row', undefined, 'First'],
		['a row that changed before the lock', 'Second', 'Second'],
	] as const) {
		test(`gives a conditional write under a parent its parent, for ${row}`, async () => {
			class Notes {
				update({ record, parent }: Context<{ record: Task; parent: Task }>) {
					return Response.json({ record: record.get('title'), parent: parent?.get('title') });
				}
			}

			const routes = defineRoutes({
				notes: resource('/tasks/:note/notes', Notes, {
					model: Task,
					parent: { model: Task, column: 'workspace_id', policy: 'notes' },
					only: ['update'],
				}),
			});

			await serve(
				routes,
				async ({ request, statements }) => {
					const response = await request('/tasks/1/notes/1', 1, {
						method: 'PUT',
						headers: { 'if-match': '*' },
					});

					expect([response.status, await response.json()]).toEqual([
						200,
						{ record: title, parent: title },
					]);
					expect(statements.some((text) => text.includes('FOR UPDATE'))).toBe(true);
				},
				{ title: 'First', onLock },
			);
		});
	}

	test('ignores conditional headers where a nested route does not act on a bound record', async () => {
		const routes = defineRoutes({
			notes: resource('/tasks/:note/notes', TaskController, {
				model: Task,
				parent: { model: Task, column: 'workspace_id', policy: 'notes' },
				input: { store: StoreTask, update: StoreTask },
				output: taskResource,
				only: ['store', 'update'],
				requireIfMatch: true,
			}),
		});

		await serve(routes, async ({ request, transactions, inventory }) => {
			const send = (path: string, method: string, headers: Record<string, string>) =>
				request(path, 1, {
					method,
					headers: { 'content-type': 'application/json', ...headers },
					body: JSON.stringify({ title: 'x' }),
				});

			expect((await send('/tasks/1/notes', 'POST', { 'if-match': '"stale"' })).status).toBe(201);
			expect((await send('/tasks/1/notes', 'POST', { 'if-none-match': '*' })).status).toBe(201);
			expect(transactions).not.toContain('rollback');
			expect((await send('/tasks/1/notes/1', 'PUT', { 'if-match': '"stale"' })).status).toBe(412);

			const spec = generateOpenApiSpec(inventory);

			const post = spec.paths['/api/v1/tasks/{note}/notes']?.post as {
				parameters: { name: string }[];
				responses: object;
			};

			expect(post.parameters.map((parameter) => parameter.name)).not.toContain('If-Match');
			expect(Object.keys(post.responses)).not.toContain('412');
		});
	});

	test('refuses an authorize() call that no policy can decide, saying so', async () => {
		const routes = defineRoutes({
			typo: post('/typo', async ({ authorize }) => {
				const said = await authorize('tasks', 'destory').catch((error: Error) => error.message);

				return { said };
			}),
		});

		await serve(
			routes,
			async ({ request }) => {
				expect(await (await request('/typo', 1, { method: 'POST' })).json()).toEqual({
					said: 'Policy class TaskPolicy ("tasks") has no method "destory".',
				});
			},
			undefined,
			{ registry: true },
		);
	});

	test('refuses authorize() in a cached action: a stored response would skip it', async () => {
		let loads = 0;

		const routes = defineRoutes({
			stats: get(
				'/stats',
				async ({ authorize }) => {
					loads += 1;
					await authorize('tasks', 'viewAny');

					return { loads };
				},
				{ auth: 'required', cache: { tags: ['tasks'] } },
			),
		});

		await serve(routes, async ({ request }) => {
			const log = await loggedBy(async () => {
				expect((await request('/stats')).status).toBe(500);
				expect((await request('/stats')).status).toBe(500);
			});

			// Nothing was stored.
			expect(loads).toBe(2);
			expect(log).toContain('is cached: declare "policy" on the route');
		});
	});

	test('answers OPTIONS of a protected route without asking who calls or running it', async () => {
		await serve(tasks(), async ({ request, statements }) => {
			const options = await request('/tasks/1', 0, { method: 'OPTIONS' });

			expect(options.status).toBe(204);
			expect(journal).toEqual([]);
			expect(statements).toEqual([]);
			expect((await request('/tasks/1', 0)).status).toBe(401);
		});
	});

	test('runs an after-commit effect once the write is committed, and none for a rollback', async () => {
		let committed: string[] = [];

		const effects: string[] = [];

		const routes = defineRoutes({
			notify: post('/notify/:outcome', ({ params, database }) => {
				if (!('afterCommit' in database)) {
					throw new Error('A write runs in a transaction.');
				}

				database.afterCommit(() => {
					effects.push(committed.join(','));
				});

				if (params.outcome === 'fail') {
					throw new ValidationError('refused');
				}

				return { queued: true };
			}),
		});

		await serve(routes, async ({ request, transactions }) => {
			committed = transactions;

			expect((await request('/notify/fail', 1, { method: 'POST' })).status).toBe(422);
			expect(effects).toEqual([]);
			expect((await request('/notify/ok', 1, { method: 'POST' })).status).toBe(200);
			expect(effects).toEqual(['rollback,commit']);
		});
	});

	test('says what an owner still lacks to use what the role grants', async () => {
		const routes = defineRoutes({
			manage: get('/manage', () => ({ ok: true }), { ability: 'workspace:manage' }),
		});

		const work = async ({ request }: Harness) => {
			const ask = async (headers: Record<string, string>) => {
				const response = await request('/manage', 1, {
					headers: {
						'x-test-abilities': 'things',
						'x-test-elevated': 'workspace:manage',
						...headers,
					},
				});

				return { status: response.status, body: await response.json() };
			};

			const owner = { 'x-test-owner': '1' };

			expect(await ask({ ...owner, 'x-test-mfa': '1' })).toMatchObject({
				status: 403,
				body: {
					code: 'ability_withheld',
					error:
						'Your role in this workspace has the ability workspace:manage, which needs a verified email address.',
				},
			});
			expect((await ask({ ...owner, 'x-test-verified': '1' })).body).toMatchObject({
				error: expect.stringContaining('which needs multi-factor authentication.'),
			});
			expect((await ask(owner)).body).toMatchObject({
				error: expect.stringContaining('multi-factor authentication and a verified email address.'),
			});
			expect((await ask({ ...owner, 'x-test-mfa': '1', 'x-test-verified': '1' })).status).toBe(200);
			// A member's role does not grant it, and neither does a token's scope.
			expect((await ask({})).body).toMatchObject({ code: 'token_ability_missing' });
			expect((await ask({ ...owner, 'x-test-token': '7' })).body).toMatchObject({
				code: 'token_ability_missing',
			});
		};

		await serve(routes, work, undefined, { checker: createTokenAbilityChecker() });
	});

	test('tells a model without a declared output to declare one', async () => {
		const routes = defineRoutes({
			one: post('/one', () => Task.create({ title: 'a' })),
		});

		await serve(routes, async ({ request }) => {
			const log = await loggedBy(async () => {
				expect((await request('/one', 1, { method: 'POST' })).status).toBe(500);
			});

			expect(log).toContain('returned a Task instance. Declare "output" on the route');
		});
	});

	test('says why an extra member route cannot send what it returned', async () => {
		class Extra extends TaskController {
			plain() {
				return { ok: true };
			}
		}

		const routes = defineRoutes({
			tasks: resource('/tasks', Extra, {
				model: Task,
				policy: 'notes',
				input: { store: StoreTask, update: StoreTask },
				output: taskResource,
				only: ['show'],
				routes: { plain: post('/:id/plain', 'plain') },
			}),
		});

		await serve(routes, async ({ request }) => {
			const logged = await loggedBy(async () => {
				expect((await request('/tasks/1/plain', 1, { method: 'POST' })).status).toBe(500);
			});

			expect(logged).toContain('api.tasks.plain');
			expect(logged).toContain('declare its own, or return a Response');
		});
	});
});
