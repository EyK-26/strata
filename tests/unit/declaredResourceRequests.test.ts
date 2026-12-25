import { expect, test } from 'bun:test';

import { buildModuleRoutes } from '@getstrata/bootstrap/buildModuleRoutes';
import { CORE_ABILITY_CHECKER_TOKEN, CORE_POLICY_GATE_TOKEN } from '@getstrata/bootstrap/config';
import type { RecordPolicyContext } from '@getstrata/bootstrap/persistenceContracts';
import { getRouteInventory } from '@getstrata/bootstrap/routePlan';
import { type Context, defineRoutes, resource } from '@getstrata/bootstrap/routes';
import { createInProcessHandler } from '@getstrata/bootstrap/web/server';
import type { AuthUser } from '@getstrata/core/auth/authContext';
import { absentAuth, authenticatedAuth } from '@getstrata/core/auth/authOutcome';
import { Policy, PolicyGate } from '@getstrata/core/auth/policy';
import { defineModel, field } from '@getstrata/core/database/model';
import { ForbiddenError } from '@getstrata/core/errors/http';
import { FormRequest } from '@getstrata/core/http/formRequest';
import { defineJsonResource } from '@getstrata/core/http/resources';
import { noContentResponse } from '@getstrata/core/http/response';
import { generateOpenApiSpec } from '@getstrata/core/openapi/generator';
import { required, stringRule } from '@getstrata/core/validation/rules';

import { ServiceContainer } from '../../src/core/contracts/container';
import { withBoundDatabase } from '../helpers/boundTableHarness';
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

test('declared resources share authorization, query and controller scope across tenant requests', async () => {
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
			const dependencies = createMockDependencies(
				container,
				undefined,
				undefined,
				(envelope, work) => invoke((database, policy) => work({ database, policy }), envelope),
				{
					tenancy: 'rls',
					allowTenantDevHeaders: true,
					features: {
						sessionEnabled: false,
						etagEnabled: true,
						emailVerificationRequired: false,
						viewsEnabled: false,
						publicReadsEnabled: false,
					},
					metadata: () => {
						let claimed = { id: 0, abilities: [] as string[] };

						return {
							authenticate: async (request) => {
								const id = Number(request.headers.get('x-test-user'));

								claimed = { id, abilities: id === 1 ? ['tasks:index'] : [] };

								return id
									? authenticatedAuth(
											{
												id,
												authVersion: 0,
												isActive: true,
												abilities: claimed.abilities,
											},
											'session',
										)
									: absentAuth;
							},
							// Each user is a member of the workspace with their number.
							memberships: async () => [{ organization_id: claimed.id, role: 'member' as const }],
							workspaceAbilities: () => claimed.abilities,
							tenant: async (id) => ({ id, slug: `workspace-${id}` }),
						};
					},
				},
			);

			// What the action sees of the request the policy decided.
			const scoped = ({
				record,
				database,
			}: Pick<Context<{ record: Task }>, 'record' | 'database'>) =>
				database === selected.get(record);

			class TaskController {
				index({ database, page }: Context) {
					return database.model(Task).query().paginate(page);
				}
				store({ database, input }: Context<{ input: typeof StoreTask }>) {
					return database.model(Task).create(input);
				}
				show(context: Context<{ record: Task; params: { id: string } }>) {
					const { record, params, tenant } = context;

					expect(record).toBeInstanceOf(Task);
					expect(String(record.get('id'))).toBe(params.id);
					expect(scoped(context)).toBe(true);
					expect(tenant.id).toBe(record.get('tenant_id'));

					return record;
				}
				update(context: Context<{ record: Task }>) {
					expect(scoped(context)).toBe(true);
					seenUpdates.add(context.record.get('id'));

					return noContentResponse();
				}
				destroy() {
					throw new Error('Denied route must not dispatch.');
				}
			}

			class SlugController {
				show({ record }: Context<{ record: Task }>) {
					return record;
				}
			}

			class KeyController {
				#prefix = 'key:';

				show({ record }: Context<{ record: KeyedTask }>) {
					return new Response(this.#prefix + record.get('slug'));
				}
			}

			const app = buildModuleRoutes(dependencies, {
				modules: [
					{
						name: 'application',
						routes: defineRoutes({
							tasks: resource('/tasks', TaskController, {
								model: Task,
								input: { store: StoreTask, update: StoreTask },
								output: project,
								actions: {
									index: { ability: 'tasks:index' },
									show: { etag: true },
									destroy: { conceal: false },
								},
							}),
							slugs: resource('/by-slug', SlugController, {
								model: Task,
								key: 'slug',
								policy: 'tasks',
								output: project,
								only: ['show'],
							}),
							keys: resource('/by-key', KeyController, {
								model: KeyedTask,
								policy: 'tasks',
								only: ['show'],
							}),
						}),
					},
				],
			});

			const spec = generateOpenApiSpec(getRouteInventory(app));

			expect(spec.paths['/api/v1/tasks/{id}']?.get).toMatchObject({
				parameters: expect.arrayContaining([
					expect.objectContaining({
						name: 'id',
						schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
					}),
				]),
			});
			expect(spec.paths['/api/v1/by-slug/{id}']?.get).toMatchObject({
				parameters: expect.arrayContaining([
					expect.objectContaining({
						name: 'id',
						schema: { type: 'string', minLength: 1 },
					}),
				]),
			});
			expect(spec.paths['/api/v1/tasks']).toMatchObject({
				post: { requestBody: { required: true } },
				get: {
					parameters: expect.arrayContaining([expect.objectContaining({ name: 'per_page' })]),
				},
			});

			const handle = createInProcessHandler({ routes: app, environment: { FRONTEND_MODE: 'api' } });

			const request = (path: string, user: number, init?: RequestInit) => {
				const headers = new Headers(init?.headers);

				headers.set('x-test-user', String(user));
				headers.set('x-tenant-id', String(user || 1));

				return handle(new Request(`https://example.test${path}`, { ...init, headers }));
			};

			expect((await request('/api/v1/tasks/1', 0)).status).toBe(401);
			expect((await request('/api/v1/tasks', 2)).status).toBe(403);
			expect(decisions).toEqual([]);
			expect(statements).toEqual([]);
			const list = await request('/api/v1/tasks?page=2&per_page=1', 1);

			expect(list.headers.get('cache-control')).toBe('private, no-store');
			expect(await list.json()).toEqual({
				data: [{ title: 'Title 1' }],
				meta: { page: 2, per_page: 1, total: 2, last_page: 2 },
			});
			expect((await request('/api/v1/tasks?per_page=0', 1)).status).toBe(400);
			const created = await request('/api/v1/tasks', 1, {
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
				request('/api/v1/tasks/1', 1),
				request('/api/v1/by-slug/shared', 2),
				request('/api/v1/by-slug/shared', 1),
			]);

			expect(await one.json()).toEqual({ title: 'Title 1' });
			expect(await two.json()).toEqual({ title: 'Title 2' });
			expect(await three.json()).toEqual({ title: 'Title 1' });
			expect(await (await request('/api/v1/by-key/shared', 1)).text()).toBe('key:shared');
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
			expect((await request('/api/v1/by-slug/hidden', 1)).status).toBe(404);
			expect((await request('/api/v1/by-slug/absent', 1)).status).toBe(404);
			expect((await request('/api/v1/tasks/99', 1)).status).toBe(404);
			expect((await request('/api/v1/tasks/invalid', 1)).status).toBe(422);
			expect((await request('/api/v1/tasks/1', 1, { method: 'DELETE' })).status).toBe(403);
			const json = { 'content-type': 'application/json' };

			const edit = (method: string, headers: Record<string, string> = {}) =>
				request('/api/v1/tasks/1', 1, {
					method,
					headers: { ...json, ...headers },
					body: JSON.stringify({ title: 'edited' }),
				});

			expect((await edit('PUT')).status).toBe(204);
			expect((await edit('PATCH', { 'if-match': '"stale"' })).status).toBe(412);
			const tag = one.headers.get('etag');

			expect(tag).toBeTruthy();
			expect((await edit('PATCH', { 'if-match': String(tag) })).status).toBe(204);
			expect(seenUpdates).toEqual(new Set([1]));
		},
	);
});
