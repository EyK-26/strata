import { expect, test } from 'bun:test';

import { CORE_ABILITY_CHECKER_TOKEN, CORE_POLICY_GATE_TOKEN } from '@getstrata/bootstrap/config';
import { ServiceContainer } from '@getstrata/bootstrap/contracts';
import { createHttpKernel } from '@getstrata/bootstrap/httpKernel';
import type { RecordPolicyContext } from '@getstrata/bootstrap/persistenceContracts';
import { compileRouteMap, getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { createInProcessHandler } from '@getstrata/bootstrap/web/server';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import { absentAuth, authenticatedAuth } from '@getstrata/core/auth/authOutcome';
import { Policy, PolicyGate } from '@getstrata/core/auth/policy';
import { defineModel, field } from '@getstrata/core/database/model';
import { ForbiddenError } from '@getstrata/core/errors/http';
import { FormRequest } from '@getstrata/core/http/formRequest';
import { defineJsonResource, paginateResource } from '@getstrata/core/http/resources';
import { createdResponse, noContentResponse } from '@getstrata/core/http/response';
import { generateOpenApiSpec } from '@getstrata/core/openapi/generator';
import { required, stringRule } from '@getstrata/core/validation/rules';

import { withBoundDatabase } from '../helpers/boundRepositoryHarness';
import { UNOPENED_POSTGRES } from '../helpers/isolatedPostgres';

import { createMockDependencies } from './testHelpers';

class Task extends defineModel({
	table: 'tasks',
	fields: {
		id: field.number(),
		slug: field.string(),
		title: field.string(),
		tenant_id: field.number(),
	},
}) {
	static $fillable = ['title'] as const;
	static $timestamps = false;
}

class KeyedTask extends defineModel({
	table: 'tasks',
	primaryKey: 'slug',
	fields: { slug: field.string(), title: field.string(), tenant_id: field.number() },
}) {}

const project = defineJsonResource<Task>()({
	title: { schema: { type: 'string' }, read: (task) => task.get('title') },
});

const StoreTask = FormRequest.rules({ title: [required(), stringRule()] });

test('model resources share authorization, query and controller scope across tenant requests', async () => {
	const decisions: string[] = [];

	const statements: Array<{ tenant: number; text: string; params: readonly unknown[] }> = [];

	const container = new ServiceContainer();

	const selected = new WeakMap<object, RecordPolicyContext['database']>();

	const seenUpdates = new Set<number>();

	class TaskPolicy extends Policy {
		override viewAny(user: AuthUser) {
			decisions.push('list');

			return user.id === 1;
		}
		override create(user: AuthUser) {
			decisions.push('create');

			return user.id === 1;
		}
		override view(user: AuthUser, task: Task, context: RecordPolicyContext) {
			selected.set(task, context.database);

			return user.id === task.get('tenant_id') && task.get('slug') !== 'hidden';
		}
		override update(user: AuthUser, task: Task, context: RecordPolicyContext) {
			selected.set(task, context.database);

			return user.id === task.get('tenant_id');
		}
	}

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({ tasks: new TaskPolicy() }));
	container.set(CORE_ABILITY_CHECKER_TOKEN, {
		tokenCan: (user, ability) => user?.abilities?.includes(ability) ?? false,
		requireAbility: (user, ability) => {
			if (!user?.abilities?.includes(ability)) {
				throw new ForbiddenError();
			}
		},
	});

	await withBoundDatabase(
		{
			definition: {
				default: 'main',
				connections: { main: UNOPENED_POSTGRES },
				models: [Task, KeyedTask],
			},
			connection: {
				async unsafe() {
					throw new Error('Unscoped SQL');
				},
				async begin(work) {
					let tenant = 0;

					return work({
						async unsafe<T>(text: string, params: readonly unknown[] = []) {
							if (text.startsWith("SELECT set_config('app.tenant_id'")) {
								tenant = Number(params[0]);

								return [];
							}

							if (!tenant) {
								throw new Error('Unscoped SQL');
							}

							statements.push({ tenant, text, params });
							const row = { id: 1, slug: 'shared', title: `Title ${tenant}`, tenant_id: tenant };

							let rows: unknown[] = [row];

							if (/count\(/i.test(text)) {
								rows = [{ count: 2 }];
							} else if (text.startsWith('INSERT')) {
								rows = [{ ...row, id: 2, title: params[0] }];
							} else if (params[0] === 'hidden') {
								rows = [{ ...row, slug: 'hidden' }];
							} else if (params[0] === 'absent' || params[0] === 99) {
								rows = [];
							}

							return rows as T[];
						},
					});
				},
			},
		},
		async (_database, invoke) => {
			const kernel = createHttpKernel(
				createMockDependencies(
					container,
					undefined,
					undefined,
					(envelope, work) => invoke((database, policy) => work({ database, policy }), envelope),
					{
						tenancy: 'rls',
						features: {
							sessionEnabled: false,
							etagEnabled: true,
							emailVerificationRequired: false,
							viewsEnabled: false,
							publicReadsEnabled: false,
						},
						metadata: () => ({
							authenticate: async (request) => {
								const id = Number(request.headers.get('x-test-user'));

								return id
									? authenticatedAuth(
											{
												id,
												authVersion: 0,
												isActive: true,
												abilities: id === 1 ? ['tasks:index'] : [],
											},
											'bearer',
										)
									: absentAuth;
							},
							memberships: async () => [],
							userTenantId: async (id) => id,
							tenant: async (id) => ({ id, slug: `workspace-${id}` }),
						}),
					},
				),
			);

			const routes = kernel.resource('/tasks', {
				model: Task,
				policy: 'tasks',
				controller: {
					index: (request, { database }) =>
						paginateResource(request, database.model(Task).query(), project, {
							headers: { 'cache-control': 'private, no-store' },
						}),
					create: () => new Response('create form'),
					store: async (request, { database }) => {
						const values = await new StoreTask().validate(request);

						return createdResponse(project(await database.model(Task).create(values)));
					},
					show(request, task, { database, established }) {
						expect(task).toBeInstanceOf(Task);
						expect(String(task.get('id'))).toBe(request.params.id);
						expect(database === selected.get(task)).toBe(true);
						expect(established.tenant.id).toBe(task.get('tenant_id'));

						return Response.json(project(task));
					},
					edit: (_request, task) => Response.json(project(task)),
					update: (_request, task, { database }) => {
						expect(database === selected.get(task)).toBe(true);
						seenUpdates.add(task.get('id'));

						return noContentResponse();
					},
					destroy: () => {
						throw new Error('Denied route must not dispatch.');
					},
				},
				actions: {
					index: { ability: 'tasks:index', openApi: { pagination: true, resource: project } },
					create: true,
					store: { openApi: { body: StoreTask, resource: project, status: 201 } },
					show: { etag: true },
					edit: true,
					update: true,
					destroy: { conceal: false },
				},
			});

			const slugs = kernel.resource('/by-slug', {
				model: Task,
				key: 'slug',
				policy: 'tasks',
				controller: { show: (_request, task) => Response.json(project(task)) },
				actions: { show: true },
			});

			class KeyController {
				#prefix = 'key:';

				show(_request: Request, task: KeyedTask) {
					return new Response(this.#prefix + task.get('slug'));
				}
			}

			const keys = kernel.resource('/by-key', {
				model: KeyedTask,
				policy: 'tasks',
				controller: new KeyController(),
				actions: { show: true },
			});

			const unregistered = kernel.resource('/unregistered', {
				model: Task,
				policy: 'missing',
				controller: { index: () => new Response(), show: () => new Response() },
				actions: { index: true, show: true },
			});

			const app = { ...routes, ...slugs, ...keys, ...unregistered };

			const spec = generateOpenApiSpec(
				getRouteInventory(compileRouteMap(app, { middleware: ['api'] })),
			);

			expect(spec.paths['/tasks/{id}']?.get).toMatchObject({
				parameters: expect.arrayContaining([
					expect.objectContaining({
						name: 'id',
						schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
					}),
				]),
			});
			expect(spec.paths['/by-slug/{id}']?.get).toMatchObject({
				parameters: expect.arrayContaining([
					expect.objectContaining({
						name: 'id',
						schema: { type: 'string', minLength: 1 },
					}),
				]),
			});
			expect(spec.paths['/tasks']).toMatchObject({
				post: { requestBody: { required: true } },
				get: {
					parameters: expect.arrayContaining([expect.objectContaining({ name: 'per_page' })]),
				},
			});

			const handle = createInProcessHandler({ routes: app, environment: { FRONTEND_MODE: 'api' } });

			const request = (path: string, user: number, init?: RequestInit) => {
				const headers = new Headers(init?.headers);

				headers.set('x-test-user', String(user));

				return handle(new Request(`https://example.test${path}`, { ...init, headers }));
			};

			expect((await request('/tasks/1', 0)).status).toBe(401);
			expect((await request('/tasks', 2)).status).toBe(403);
			expect(decisions).toEqual([]);
			expect(statements).toEqual([]);
			expect((await request('/unregistered', 1)).status).toBe(403);
			expect((await request('/unregistered/1', 1)).status).toBe(404);

			const list = await request('/tasks?page=2&per_page=1', 1);

			expect(list.headers.get('cache-control')).toBe('private, no-store');
			expect(await list.json()).toEqual({
				data: [{ title: 'Title 1' }],
				meta: { page: 2, per_page: 1, total: 2, last_page: 2 },
			});
			expect((await request('/tasks?per_page=0', 1)).status).toBe(400);
			expect(await (await request('/tasks/create', 1)).text()).toBe('create form');
			expect((await request('/tasks/create', 2)).status).toBe(403);
			const created = await request('/tasks', 1, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ title: 'new', tenant_id: 2 }),
			});

			expect(created.status).toBe(201);
			expect(await created.json()).toEqual({ title: 'new' });
			expect(statements.find(({ text }) => text.startsWith('INSERT'))).toMatchObject({
				tenant: 1,
				params: ['new'],
			});

			const [one, two, three] = await Promise.all([
				request('/tasks/1', 1),
				request('/by-slug/shared', 2),
				request('/by-slug/shared', 1),
			]);

			expect(await one.json()).toEqual({ title: 'Title 1' });
			expect(await two.json()).toEqual({ title: 'Title 2' });
			expect(await three.json()).toEqual({ title: 'Title 1' });
			expect(await (await request('/by-key/shared', 1)).text()).toBe('key:shared');
			expect(
				statements.some(
					({ tenant, text, params }) =>
						tenant === 2 && text.includes('"slug" =') && params[0] === 'shared',
				),
			).toBe(true);
			expect(
				statements.some(
					({ tenant, text, params }) => tenant === 1 && text.includes('"id" =') && params[0] === 1,
				),
			).toBe(true);
			expect((await request('/by-slug/hidden', 1)).status).toBe(404);
			expect((await request('/by-slug/absent', 1)).status).toBe(404);
			expect((await request('/tasks/99', 1)).status).toBe(404);
			expect((await request('/tasks/invalid', 1)).status).toBe(422);
			expect((await request('/tasks/1/edit', 2)).status).toBe(200);
			expect((await request('/tasks/1', 1, { method: 'DELETE' })).status).toBe(403);
			expect((await request('/tasks/1', 1, { method: 'PUT' })).status).toBe(412);
			expect(
				(await request('/tasks/1', 1, { method: 'PATCH', headers: { 'if-match': '"stale"' } }))
					.status,
			).toBe(412);
			const tag = one.headers.get('etag');

			expect(tag).toBeTruthy();
			expect(
				(await request('/tasks/1', 1, { method: 'PATCH', headers: { 'if-match': String(tag) } }))
					.status,
			).toBe(204);
			expect(seenUpdates).toEqual(new Set([1]));
		},
	);
});

test('invalid conventional resource declarations are refused at boot', () => {
	const container = new ServiceContainer();

	container.set(CORE_POLICY_GATE_TOKEN, new PolicyGate({}));
	const kernel = createHttpKernel(createMockDependencies(container));

	const handler = () => new Response();

	const model = {
		model: Task,
		policy: 'tasks',
		controller: { show: handler, index: handler },
		actions: { show: true },
	};

	const declare = (options: unknown) => Reflect.apply(kernel.resource, kernel, ['/tasks', options]);

	expect(() => declare({ ...model, policy: '' })).toThrow('require a policy');
	expect(() => declare({ ...model, auth: 'guest' })).toThrow('require authenticated routes');
	expect(() => declare({ ...model, actions: { unknown: true } })).toThrow(
		'Invalid resource action',
	);
	expect(() => declare({ ...model, actions: { show: null } })).toThrow('Invalid resource action');
	expect(() => declare({ ...model, controller: {} })).toThrow(
		'HTTP route handler must be a function',
	);
	expect(() => declare({ ...model, actions: { index: { allowAnonymous: true } } })).toThrow(
		'Invalid model resource action option',
	);
	expect(() => declare({ ...model, key: 'absent' })).toThrow(
		'must be a declared string or number field',
	);
});
