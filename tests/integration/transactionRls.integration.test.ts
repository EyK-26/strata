import { beforeAll, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';

import {
	currentAuthUser,
	currentCredentialSource,
	runWithAuthContext,
} from '#core/auth/authContext';
import { AuthManager, CompositeGuard } from '#core/auth/guard';
import type { ScopedPolicy } from '#core/contracts/persistence';
import type { DatabaseDefinition } from '#core/database/driverPorts';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { DatabaseSession, TransactionSession } from '#core/database/session';
import { defineTable } from '#core/database/table';
import { createCsrfTokenCookie, csrfTokenOptionsFromEnvironment } from '#core/http/csrfToken';
import { currentRequestMeta, runWithRequestMeta } from '#core/http/requestMetaContext';
import {
	currentWorkspace,
	currentWorkspaceId,
	runWithWorkspace,
	type WorkspaceContext,
} from '#core/workspace/workspaceContext';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { authFixtureOutcome } from '../helpers/authOutcome';
import { type DatabaseInvocation, withBoundDatabase } from '../helpers/boundTableHarness';
import { csrfOptionsFromEnvironment, csrfProtection } from '../helpers/csrf';
import { enterTransport } from '../helpers/enterTransport';
import { hostWorkspaceMiddleware } from '../helpers/hostWorkspaceMiddleware';
import { sessionSql } from '../helpers/nativePersistenceApplication';
import { createMockDependencies, defaultTestWorkspace } from '../unit/testHelpers';

const rlsUrl = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

async function withRls(
	work: (invoke: DatabaseInvocation) => Promise<void>,
	registry: Pick<DatabaseDefinition, 'models'> = {},
	max = 5,
) {
	if (!rlsUrl) {
		throw Error('A restricted Postgres test URL is required.');
	}

	await withBoundDatabase(
		{
			definition: {
				main: { url: rlsUrl, max },
				...registry,
			},
		},
		(_root, invoke) => work(invoke),
	);
}

function workspaceRun<T>(
	invoke: DatabaseInvocation,
	workspace: WorkspaceContext,
	work: (selected: TransactionSession, policy: ScopedPolicy) => T | Promise<T>,
): Promise<T> {
	return invoke(
		(database, policy) =>
			runWithWorkspace(workspace, () =>
				policy.run(database, { kind: 'workspace', workspaceId: workspace.id }, (selected) =>
					work(selected, policy),
				),
			),
		{
			kind: 'command',
			workspace: { id: workspace.id },
			actor: { kind: 'system', policy: 'integration.workspace' },
		},
	);
}

async function settings(selected: DatabaseSession | TransactionSession) {
	const [row] = await selected.execute<{
		workspace: string | null;
		identifier: string | null;
	}>({
		text: `SELECT NULLIF(current_setting('app.workspace_id', true), '') AS workspace,NULLIF(current_setting('app.account_identifier', true), '') AS identifier`,
		params: [],
	});

	if (!row) {
		throw Error('Postgres returned no transaction settings.');
	}

	return row;
}

describe.skipIf(!rlsUrl)('real Postgres transaction/RLS composition', () => {
	beforeAll(async () => {
		await withRls(async (invoke) => {
			await invoke(async (database) => {
				const [role] = await database.execute<{ rolsuper: boolean; rolbypassrls: boolean }>({
					text: 'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
					params: [],
				});

				expect(role?.rolsuper).toBe(false);
				expect(role?.rolbypassrls).toBe(false);
			});
		});
	});
	test.each(['transaction', 'reserved', 'workspace', 'identifier'])(
		'cold and queued %s callbacks retain complete caller context',
		async (mode) =>
			withRls(
				async (invoke) => {
					const appContext = new AsyncLocalStorage<string>();

					const values = await Promise.all(
						Array.from({ length: 6 }, (_, index) => {
							const id = index + 1,
								workspace = { ...defaultTestWorkspace, id };

							return runWithWorkspace(workspace, () =>
								runWithAuthContext(
									{ isActive: true, authVersion: 0, id, role: 'member' },
									'bearer',
									() =>
										runWithRequestMeta(
											{
												ipAddress: '127.0.0.1',
												userAgent: `caller-${id}`,
												resolveCspNonce: () => `nonce-${id}`,
											},
											() =>
												appContext.run(`app-${id}`, () =>
													invoke(
														async (database, policy) => {
															expect(currentWorkspace()).toBeNull();

															return runWithWorkspace(workspace, async () => {
																const check = () => {
																	expect(currentAuthUser()?.id).toBe(id);
																	expect(currentCredentialSource()).toBe('bearer');
																	expect(currentWorkspaceId()).toBe(id);
																	expect(currentRequestMeta().userAgent).toBe(`caller-${id}`);
																	expect(currentRequestMeta().resolveCspNonce?.()).toBe(
																		`nonce-${id}`,
																	);
																	expect(appContext.getStore()).toBe(`app-${id}`);
																};

																const work = async (child: TransactionSession) => {
																	check();
																	await child.execute({
																		text: 'SELECT pg_sleep(0.005)',
																		params: [],
																	});
																	check();
																	await child.transaction(async () => {
																		check();
																	});
																	await expect(
																		child.transaction(async () => {
																			check();
																			throw new Error('Nested caller failure');
																		}),
																	).rejects.toThrow('Nested caller failure');
																	check();

																	return id;
																};

																const result =
																	mode === 'reserved'
																		? await database.transaction(work, {
																				acquisitionSignal: new AbortController().signal,
																			})
																		: mode === 'transaction'
																			? await database.transaction(work)
																			: await policy.run(
																					database,
																					mode === 'workspace'
																						? { kind: 'workspace', workspaceId: id }
																						: { kind: 'identifier', identifier: id },
																					work,
																				);

																check();

																return result;
															});
														},
														{
															kind: 'command',
															workspace: { id },
															actor: { kind: 'system', policy: 'integration.context' },
														},
													),
												),
										),
								),
							);
						}),
					);

					expect(values).toEqual([1, 2, 3, 4, 5, 6]);
					expect(currentAuthUser()).toBeNull();
					expect(currentCredentialSource()).toBeNull();
					expect(appContext.getStore()).toBeUndefined();
				},
				{},
				1,
			),
	);
	test('real concurrent JSON/HTML requests preserve bearer admission and cookie CSRF', async () =>
		withRls(
			async (invoke) => {
				const marker = new AsyncLocalStorage<string>();

				const auth = new AuthManager(
					new CompositeGuard([
						{
							schemes: ['bearer'],
							authenticate(request) {
								return authFixtureOutcome(
									(async () => {
										const match = /^Bearer fixture-(\d+)$/.exec(
											request.headers.get('authorization') ?? '',
										);

										return match
											? { isActive: true, authVersion: 0, id: Number(match[1]), role: 'member' }
											: null;
									})(),
									'bearer',
								);
							},
						},
						{
							authenticate(request) {
								return authFixtureOutcome(
									(async () => {
										const match = /fixture_user=(\d+)/.exec(request.headers.get('cookie') ?? '');

										return match
											? { isActive: true, authVersion: 0, id: Number(match[1]), role: 'member' }
											: null;
									})(),
								);
							},
						},
					]),
				);

				const kernel = createHttpKernel(
					createMockDependencies(
						new ServiceContainer(),
						undefined,
						undefined,
						(envelope, work) => invoke((database, policy) => work({ database, policy }), envelope),
						{
							workspaces: true,
							production: false,
							allowWorkspaceDevHeaders: true,
							metadata: () => ({
								authenticate: (request) => auth.authenticate(request),
								memberships: async (user) => [{ workspace_id: user.id, role: 'member' }],
								workspaceAbilities: () => [],
								workspace: async (id) => ({ ...defaultTestWorkspace, id }),
							}),
						},
					),
				);

				const csrf = csrfProtection(csrfOptionsFromEnvironment(process.env));

				const business = async (
					request: Request,
					ports: import('#bootstrap/persistenceContracts').BusinessRequestPorts,
				) => {
					if (!ports.established.auth.user) {
						return Response.json({ error: 'Unauthenticated' }, { status: 401 });
					}

					return csrf(request, async () => {
						await ports.database.execute({ text: 'SELECT pg_sleep(0.005)', params: [] });
						const result = {
							id: currentAuthUser()?.id,
							source: currentCredentialSource(),
							workspace: currentWorkspaceId(),
							marker: marker.getStore(),
						};

						return new URL(request.url).pathname === '/html'
							? new Response(
									`<p>${result.id}:${result.source}:${result.workspace}:${result.marker}</p>`,
									{ headers: { 'content-type': 'text/html' } },
								)
							: Response.json(result);
					});
				};

				const json = enterTransport(kernel.route(business, { token: 'identity' })),
					html = enterTransport(kernel.route(business, { surface: 'web', token: 'identity' }));

				const server = Bun.serve({
					port: 0,
					fetch: (request) =>
						marker.run(request.headers.get('x-fixture-marker') ?? '', () =>
							runWithRequestMeta({ ipAddress: '127.0.0.1', userAgent: 'fixture' }, () =>
								new URL(request.url).pathname === '/html' ? html(request) : json(request),
							),
						),
				});

				const origin = `http://localhost:${server.port}`;

				try {
					const responses = await Promise.all(
						Array.from({ length: 6 }, async (_, index) => {
							const id = index + 1,
								path = index % 2 ? '/html' : '/json';

							const response = await fetch(origin + path, {
								method: 'POST',
								headers: {
									authorization: `Bearer fixture-${id}`,
									'x-workspace-id': String(id),
									'x-fixture-marker': `request-${id}`,
								},
							});

							expect(response.status).toBe(200);

							if (path === '/json') {
								expect(await response.json()).toEqual({
									id,
									source: 'bearer',
									workspace: id,
									marker: `request-${id}`,
								});
							} else {
								expect(await response.text()).toBe(`<p>${id}:bearer:${id}:request-${id}</p>`);
							}

							return response.status;
						}),
					);

					expect(responses).toEqual([200, 200, 200, 200, 200, 200]);
					const csrf = createCsrfTokenCookie(csrfTokenOptionsFromEnvironment(process.env));

					await Promise.all(
						Array.from({ length: 6 }, async (_, index) => {
							const id = index + 1;

							const headers = {
								origin,
								cookie: `fixture_user=${id}; ${csrf.cookie.split(';')[0]}`,
								'x-workspace-id': String(id),
								'x-fixture-marker': `cookie-${id}`,
							};

							const rejected = await fetch(`${origin}/json`, { method: 'POST', headers });

							expect(rejected.status).toBe(403);
							const accepted = await fetch(`${origin}/json`, {
								method: 'POST',
								headers: { ...headers, 'x-csrf-token': csrf.token },
							});

							expect(accepted.status).toBe(200);
							expect(await accepted.json()).toEqual({
								id,
								source: 'session',
								workspace: id,
								marker: `cookie-${id}`,
							});
							const invalid = await fetch(`${origin}/json`, {
								method: 'POST',
								headers: {
									...headers,
									authorization: 'Bearer invalid',
									'x-csrf-token': csrf.token,
								},
							});

							expect(invalid.status).toBe(401);
						}),
					);
					expect(currentAuthUser()).toBeNull();
					expect(marker.getStore()).toBeUndefined();
				} finally {
					await server.stop(true);
				}
			},
			{},
			1,
		));
	test('workspace switching is rejected without changing SQL or async context', async () =>
		withRls(async (invoke) => {
			await workspaceRun(invoke, defaultTestWorkspace, async (selected, policy) => {
				await expect(
					policy.run(selected, { kind: 'workspace', workspaceId: 2 }, async () => undefined),
				).rejects.toThrow('workspace identity mismatch');
				expect(currentWorkspaceId()).toBe(1);
				expect((await settings(selected)).workspace).toBe('1');
			});
		}));
	test('same-workspace nested scopes restore workspace and identifier on success and failure', async () =>
		withRls(async (invoke) => {
			await invoke(
				(database, policy) =>
					runWithWorkspace(defaultTestWorkspace, () =>
						policy.run(database, { kind: 'identifier', identifier: 'pinned' }, async (selected) => {
							const before = await settings(selected);

							await policy.run(
								selected,
								{ kind: 'workspace', workspaceId: 1 },
								async (workspace) => {
									expect((await settings(workspace)).workspace).toBe('1');
									await policy.run(workspace, { kind: 'workspace', workspaceId: 1 }, async () => {
										expect(currentWorkspaceId()).toBe(1);
									});
								},
							);
							expect(await settings(selected)).toEqual(before);
							await expect(
								policy.run(selected, { kind: 'workspace', workspaceId: 1 }, async () => {
									throw new Error('scope failed');
								}),
							).rejects.toThrow('scope failed');
							expect(await settings(selected)).toEqual(before);
						}),
					),
				{
					kind: 'command',
					workspace: { id: 1 },
					actor: { kind: 'system', policy: 'integration.explicit-identifier' },
				},
			);
		}));
	test('SQL failures roll back to savepoints and restricted-role RLS still applies', async () => {
		await withRls(async (invoke) => {
			await workspaceRun(invoke, defaultTestWorkspace, async (selected, _policy) => {
				const db = sessionSql(selected);

				await db.unsafe(
					'CREATE TEMP TABLE composition_rls (workspace_id INTEGER, value INTEGER UNIQUE) ON COMMIT DROP',
				);
				await db.unsafe('ALTER TABLE composition_rls ENABLE ROW LEVEL SECURITY');
				await db.unsafe('ALTER TABLE composition_rls FORCE ROW LEVEL SECURITY');
				await db.unsafe(
					"CREATE POLICY composition_scope ON composition_rls USING (workspace_id = current_setting('app.workspace_id')::integer)",
				);
				await db.unsafe('INSERT INTO composition_rls VALUES (1, 1)');
				await expect(
					selected.transaction(async (child) => {
						const db = sessionSql(child);

						await db.unsafe('INSERT INTO composition_rls VALUES (1, 2)');
						await db.unsafe('INSERT INTO composition_rls VALUES (2, 3)');
					}),
				).rejects.toThrow();
				expect(await db.unsafe('SELECT value FROM composition_rls')).toEqual([{ value: 1 }]);
				await db.unsafe('INSERT INTO composition_rls VALUES (1, 4)');
			});
		});
	});

	test('trusted host requests preserve concurrent restricted-role RLS settings', async () => {
		await withRls(async (invoke) => {
			const middleware = hostWorkspaceMiddleware({
				production: true,
				allowDevHeaders: false,
				workspaceSelection: {
					resolveWorkspaceId: async (host) =>
						host === 'first.example' ? 1 : host === 'second.example' ? 2 : null,
				},
				resolveWorkspace: async (id) => ({ id, slug: `host-${id}` }),
			});

			await Promise.all(
				[1, 2, 1, 2].map(async (id) => {
					const response = await middleware(
						new Request(`https://${id === 1 ? 'first' : 'second'}.example/catalog`, {
							headers: { 'x-workspace-id': '999' },
						}),
						async () =>
							workspaceRun(invoke, { ...defaultTestWorkspace, id }, async (selected) => {
								const db = sessionSql(selected);

								await db.unsafe('SELECT pg_sleep(0.02)');
								expect(currentWorkspaceId()).toBe(id);
								expect((await settings(selected)).workspace).toBe(String(id));
								await db.unsafe('CREATE TEMP TABLE host_rls (workspace_id INTEGER) ON COMMIT DROP');
								await db.unsafe('ALTER TABLE host_rls ENABLE ROW LEVEL SECURITY');
								await db.unsafe('ALTER TABLE host_rls FORCE ROW LEVEL SECURITY');
								await db.unsafe(
									"CREATE POLICY host_scope ON host_rls USING (workspace_id = current_setting('app.workspace_id')::integer)",
								);
								await db.unsafe('INSERT INTO host_rls VALUES ($1)', [id]);
								await expect(
									selected.transaction((child) =>
										sessionSql(child).unsafe('INSERT INTO host_rls VALUES ($1)', [id + 1]),
									),
								).rejects.toThrow();
								expect(await db.unsafe('SELECT workspace_id FROM host_rls')).toEqual([
									{ workspace_id: id },
								]);

								return new Response('ok');
							}),
					);

					expect(response.status).toBe(200);
				}),
			);
		});
	});
	test('concurrent root requests retain independent SQL workspace settings', async () => {
		await withRls(async (invoke) => {
			await Promise.all(
				[1, 2, 3].map((id) =>
					workspaceRun(invoke, { ...defaultTestWorkspace, id }, async (selected, _policy) => {
						const db = sessionSql(selected);

						await db.unsafe('SELECT pg_sleep(0.02)');
						expect(currentWorkspaceId()).toBe(id);
						expect((await settings(selected)).workspace).toBe(String(id));
					}),
				),
			);
		});
	});
	test('registered models preserve concurrent restricted-role RLS and savepoint rollback', async () => {
		class CompositionModelEntity extends defineModel({
			table: 'composition_models',
			fields: { id: field.number(), workspace_id: field.number(), value: field.number() },
		}) {
			static $guarded = [];
			static $timestamps = false;
		}

		await withRls(
			async (invoke) => {
				await Promise.all(
					[1, 2, 3].map((id) =>
						workspaceRun(invoke, { ...defaultTestWorkspace, id }, async (selected, _policy) => {
							const db = sessionSql(selected);

							const CompositionModel = selected.model(CompositionModelEntity);

							await db.unsafe(
								'CREATE TEMP TABLE composition_models (id INTEGER PRIMARY KEY, workspace_id INTEGER, value INTEGER) ON COMMIT DROP',
							);
							await db.unsafe('ALTER TABLE composition_models ENABLE ROW LEVEL SECURITY');
							await db.unsafe('ALTER TABLE composition_models FORCE ROW LEVEL SECURITY');
							await db.unsafe(
								"CREATE POLICY composition_model_scope ON composition_models USING (workspace_id = current_setting('app.workspace_id')::integer)",
							);
							await CompositionModel.create({ id: 1, workspace_id: id, value: id });
							await expect(
								selected.transaction(async (child) => {
									const CompositionModel = child.model(CompositionModelEntity);

									await CompositionModel.create({ id: 2, workspace_id: id, value: 2 });
									await CompositionModel.create({ id: 3, workspace_id: id + 1, value: 3 });
								}),
							).rejects.toThrow();
							expect(await CompositionModel.find(2)).toBeNull();
							expect((await CompositionModel.findOrFail(1)).get('workspace_id')).toBe(id);
							const projection = CompositionModel.query().select('value');

							expect(await projection.first()).toEqual({ value: id });
							expect(await projection.get()).toEqual([{ value: id }]);
							expect((await settings(selected)).workspace).toBe(String(id));
						}),
					),
				);
			},
			{ models: [CompositionModelEntity] },
		);
	});
	test('scoped cursor and chunk reads of a restricted role keep to the workspace of each concurrent transaction', async () => {
		type Row = { id: number; workspace_id: number };

		const table = defineTable<Row, 'id'>({
			name: 'composition_scopes',
			primaryKey: 'id',
			columns: ['id', 'workspace_id'],
		});

		class ScopedEntity extends defineModel({
			table: 'composition_scopes',
			fields: {
				id: field.number(),
				workspace_id: field.number(),
				deleted_at: field.nullable(field.timestamp()),
			},
			softDeletes: true,
		}) {
			static $guarded = [];
			static $timestamps = false;
		}

		await withRls(
			async (invoke) => {
				await Promise.all(
					[1, 2, 3].map((id) =>
						workspaceRun(invoke, { ...defaultTestWorkspace, id }, async (selected, _policy) => {
							const db = sessionSql(selected);

							const Scoped = selected.model(ScopedEntity);

							await db.unsafe(
								'CREATE TEMP TABLE composition_scopes (id INTEGER PRIMARY KEY, workspace_id INTEGER, deleted_at TIMESTAMPTZ) ON COMMIT DROP',
							);
							await db.unsafe('ALTER TABLE composition_scopes ENABLE ROW LEVEL SECURITY');
							await db.unsafe('ALTER TABLE composition_scopes FORCE ROW LEVEL SECURITY');
							await db.unsafe(
								"CREATE POLICY scoped_workspace ON composition_scopes USING (workspace_id = current_setting('app.workspace_id')::integer)",
							);
							await Scoped.create({ id: 1, workspace_id: id });
							await Scoped.create({ id: 2, workspace_id: id, deleted_at: new Date() });
							expect(await Scoped.query().where({ id: 2 }).get()).toEqual([]);
							expect(
								(await Scoped.query().where({ id: 1 }).orWhere({ id: 2 }).get()).map(
									(row) => row.id,
								),
							).toEqual([1]);
							expect(
								(await Scoped.cursorPaginate({ perPage: 10 })).data.map((row) => row.id),
							).toEqual([1]);
							const values: number[] = [];

							await Scoped.chunk(1, async (rows) => {
								values.push(...rows.map((row) => row.get('workspace_id')));
							});
							expect(values).toEqual([id]);
							expect(await selected.table(table).count()).toBe(2);
							expect((await settings(selected)).workspace).toBe(String(id));
						}),
					),
				);
			},
			{ models: [ScopedEntity] },
		);
	});
	test('related model scopes preserve concurrent restricted-role connections', async () => {
		class ChildEntity extends defineModel({
			table: 'relation_scope_children',
			fields: {
				id: field.number(),
				workspace_id: field.number(),
				deleted_at: field.nullable(field.timestamp()),
			},
			softDeletes: true,
		}) {
			static $guarded = [];
			static $timestamps = false;
		}

		class ParentEntity extends defineModel({
			table: 'relation_scope_parents',
			fields: { id: field.number(), workspace_id: field.number(), child_id: field.number() },
		}) {
			static $guarded = [];
			static $timestamps = false;

			children() {
				return this.hasMany(ChildEntity, 'workspace_id');
			}
			child() {
				return this.belongsTo(ChildEntity, 'child_id');
			}
		}

		await withRls(
			async (invoke) => {
				await Promise.all(
					[1, 2, 3].map((id) =>
						workspaceRun(invoke, { ...defaultTestWorkspace, id }, async (selected, _policy) => {
							const db = sessionSql(selected);

							const Child = selected.model(ChildEntity);

							const Parent = selected.model(ParentEntity);

							for (const name of ['relation_scope_children', 'relation_scope_parents']) {
								await db.unsafe(
									name === 'relation_scope_children'
										? 'CREATE TEMP TABLE relation_scope_children (id INTEGER PRIMARY KEY, workspace_id INTEGER, deleted_at TIMESTAMPTZ) ON COMMIT DROP'
										: 'CREATE TEMP TABLE relation_scope_parents (id INTEGER PRIMARY KEY, workspace_id INTEGER, child_id INTEGER) ON COMMIT DROP',
								);
								await db.unsafe(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`);
								await db.unsafe(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
								await db.unsafe(
									`CREATE POLICY relation_scope ON ${name} USING (workspace_id = current_setting('app.workspace_id')::integer)`,
								);
							}

							await Child.create({ id: 1, workspace_id: id });
							await Child.create({ id: 2, workspace_id: id, deleted_at: new Date() });
							await Parent.create({ id, workspace_id: id, child_id: 2 });
							const parent = await Parent.findOrFail(id);

							expect((await parent.children().get()).map((row) => row.get('workspace_id'))).toEqual(
								[id],
							);
							expect(await parent.child().get()).toBeNull();
							const loaded = (await Parent.query().with('children', 'child').get())[0];

							expect(
								loaded?.loaded<Array<{ id: unknown }>>('children')?.map((row) => row.id),
							).toEqual([1]);
							expect(loaded?.loaded('child')).toBeUndefined();
							expect(
								(await Parent.query().whereHas('children').get()).map((row) => row.id),
							).toEqual([id]);
							expect(
								await Parent.whereDoesntHave('children', (query) => {
									query.where({ id: 1 });
								}).get(),
							).toEqual([]);
							const withoutInactive = await Parent.whereDoesntHave('children', (query) => {
								query.where({ id: 2 });
							}).get();

							expect(withoutInactive.map((row) => row.id)).toEqual([id]);
							expect(await Parent.query().whereHas('child').get()).toEqual([]);
							expect((await settings(selected)).workspace).toBe(String(id));
						}),
					),
				);
			},
			{
				models: [ChildEntity, ParentEntity],
			},
		);
	});
	test('changed-field writes preserve stale edits, mutable dates and timestamp no-ops under RLS', async () => {
		class ItemEntity extends defineModel({
			table: 'dirty_rls_items',
			fields: {
				id: field.number(),
				workspace_id: field.number(),
				title: field.string(),
				qty: field.number(),
				metadata: field.json<{ tags: string[] }>(),
				published_at: field.timestamp(),
				created_at: field.timestamp(),
				updated_at: field.timestamp(),
			},
		}) {
			static $guarded = [];
		}

		await withRls(
			async (invoke) => {
				await Promise.all(
					[1, 2, 3].map((workspaceId) =>
						workspaceRun(
							invoke,
							{ ...defaultTestWorkspace, id: workspaceId },
							async (selected, _policy) => {
								const db = sessionSql(selected);

								const Item = selected.model(ItemEntity);

								await db.unsafe(
									'CREATE TEMP TABLE dirty_rls_items(id INTEGER PRIMARY KEY, workspace_id INTEGER, title TEXT, qty INTEGER, metadata JSONB, published_at TIMESTAMPTZ, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ) ON COMMIT DROP',
								);
								await db.unsafe('ALTER TABLE dirty_rls_items ENABLE ROW LEVEL SECURITY');
								await db.unsafe('ALTER TABLE dirty_rls_items FORCE ROW LEVEL SECURITY');
								await db.unsafe(
									"CREATE POLICY workspace_rows ON dirty_rls_items USING (workspace_id = current_setting('app.workspace_id')::integer)",
								);
								await Item.create({
									id: 1,
									workspace_id: workspaceId,
									title: 'original',
									qty: 10,
									metadata: { tags: ['a'] },
									published_at: new Date('2026-01-01T00:00:00Z'),
								});
								const first = await Item.findOrFail(1);

								const second = await Item.findOrFail(1);

								await first.update({ title: 'changed' });
								second.get('published_at').setUTCFullYear(2027);
								second.get('metadata').tags.push('b');
								await second.update({ qty: 11 });
								const persisted = await Item.findOrFail(1);

								expect(persisted.toObject()).toMatchObject({
									workspace_id: workspaceId,
									title: 'changed',
									qty: 11,
									metadata: { tags: ['a', 'b'] },
								});
								expect(persisted.get('published_at').getUTCFullYear()).toBe(2027);
								const updated = persisted.get('updated_at').getTime();

								await db.unsafe('SELECT pg_sleep(0.005)');
								await persisted.save();
								expect((await Item.findOrFail(1)).get('updated_at').getTime()).toBe(updated);
								await persisted.update({ qty: 12 });
								expect(persisted.get('updated_at').getTime()).toBeGreaterThan(updated);
								expect((await settings(selected)).workspace).toBe(String(workspaceId));
							},
						),
					),
				);
			},
			{ models: [ItemEntity] },
		);
	});
});
