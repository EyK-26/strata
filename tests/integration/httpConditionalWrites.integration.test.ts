import { expect, mock, test } from 'bun:test';
import assert from 'node:assert/strict';

import { SQL } from 'bun';

import { CORE_POLICY_GATE_TOKEN } from '#bootstrap/config';
import type { BusinessRequestPorts } from '#bootstrap/persistenceContracts';
import type { Model } from '#core/database/model';
import { defineModel, field } from '#core/database/modelAuthoring';
import type { TransactionSession } from '#core/database/session';
import { ConflictError, ForbiddenError, PreconditionFailedError } from '#core/errors/http';
import { etagFromModel } from '#core/http/etag';
import { bindRecord } from '#core/http/securedRouteModelBinding';

import { createHttpKernel } from '../../src/bootstrap/httpKernel';
import { ServiceContainer } from '../../src/core/contracts/container';
import { withBoundDatabase } from '../helpers/boundTableHarness';
import { enterTransport } from '../helpers/enterTransport';
import { withIsolatedBoundDatabase } from '../helpers/isolatedBoundDatabase';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { bunRoutes } from '../helpers/openServer';
import { byId, byKey } from '../helpers/recordFinders';
import { createMockDependencies } from '../unit/testHelpers';

class NumericEntry extends defineModel({
	table: 'numeric_entries',
	fields: { id: field.number(), workspace_id: field.number(), name: field.string() },
}) {
	static $timestamps = false;
	static $fillable = ['name'] as const;
}

class KeyedEntry extends defineModel({
	table: 'keyed_entries',
	primaryKey: 'key',
	fields: {
		key: field.string(),
		slug: field.string(),
		workspace_id: field.number(),
		name: field.string(),
	},
}) {
	static $timestamps = false;
	static $fillable = ['name'] as const;
}

type Entry = NumericEntry | KeyedEntry;

function latch() {
	return Promise.withResolvers<void>();
}

const uuid = 'edd4668a-5401-4124-bcf1-1912cf9caac3';

const otherUuid = '75cc1fce-efbe-414a-909e-543233645503';

const trials = [
	['/numeric/1', 'PUT', 'PATCH', 'stale', 412],
	[`/uuid/${uuid}`, 'PATCH', 'DELETE', 'stale', 412],
	['/slug/things', 'DELETE', 'DELETE', 'stale', 412],
	['/numeric/1', 'PUT', 'PATCH', 'wildcard', 204],
	['/numeric/1', 'PUT', 'PATCH', 'list', 204],
	['/numeric/1', 'PUT', 'PATCH', 'denied', 404],
	['/numeric/1', 'PUT', 'PATCH', 'changed target', 412],
	['/numeric/1', 'PUT', 'PATCH', 'cached snapshot', 412],
	['/numeric/1', 'PUT', 'PATCH', 'mutated snapshot', 412],
	// The lookup under the lock finds nothing, as when the record moved to another parent.
	['/numeric/1', 'PUT', 'PATCH', 'moved', 412],
] as const;

for (const workspaces of [false, true]) {
	test(`conditional HTTP writes linearize competing operations ${workspaces ? 'with' : 'without'} workspaces`, async () => {
		await withIsolatedPostgres(async (isolated) => {
			const admin = new SQL(isolated.url);

			const applicationUrl = workspaces
				? new URL(process.env.APP_DATABASE_URL ?? '')
				: new URL(isolated.url);

			applicationUrl.pathname = `/${isolated.name}`;

			try {
				await admin.unsafe(
					`CREATE TABLE numeric_entries (id INTEGER NOT NULL, workspace_id INTEGER NOT NULL, name TEXT NOT NULL, PRIMARY KEY (id, workspace_id)); CREATE TABLE keyed_entries (key UUID NOT NULL, slug TEXT NOT NULL, workspace_id INTEGER NOT NULL, name TEXT NOT NULL, PRIMARY KEY (key, workspace_id));`,
				);

				if (workspaces) {
					for (const table of ['numeric_entries', 'keyed_entries']) {
						await admin.unsafe(
							`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY; CREATE POLICY own_row ON ${table} USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::integer); GRANT SELECT, UPDATE, DELETE ON ${table} TO strata_app;`,
						);
					}
				}

				const statements: string[] = [];

				await withBoundDatabase(
					{
						definition: {
							main: { url: applicationUrl.href, max: 4 },
							models: [NumericEntry, KeyedEntry],
						},
						observe: ({ text }) => statements.push(text),
					},
					async (database, invoke) => {
						if (workspaces) {
							expect(
								await database.execute({
									text: 'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
									params: [],
								}),
							).toEqual([{ rolsuper: false, rolbypassrls: false }]);
						}

						const container = new ServiceContainer();

						const dependencies = createMockDependencies(
							container,
							undefined,
							undefined,
							(envelope, work) =>
								invoke((selected, policy) => work({ database: selected, policy }), envelope),
							{
								workspaces,
								features: {
									etagEnabled: true,
									emailVerificationRequired: false,
									viewsEnabled: false,
								},
								metadata: () => ({
									authenticate: async () => ({
										status: 'authenticated',
										user: { id: 1, authVersion: 0, isActive: true, role: 'member' },
										credentialSource: 'basic',
									}),
									memberships: async () => [{ workspace_id: 1, role: 'member' }],
									workspaceAbilities: () => [],
									workspace: async (id) => ({ id, slug: `workspace-${id}` }),
								}),
							},
						);

						let competing: (typeof trials)[number][3] = 'stale';

						let contenderLookups = 0;

						let contenderReauthorizations = 0;

						let cached: NumericEntry | null = null;

						container.set(CORE_POLICY_GATE_TOKEN, {
							allows: async () => true,
							authorize: async () => {},
							authorizeRecord: async (_resource, action, _user, model) => {
								if (
									action === 'update' &&
									model instanceof NumericEntry &&
									model.get('name') === 'replaced'
								) {
									contenderReauthorizations++;

									if (competing === 'denied') {
										throw new ForbiddenError('Current row is out of policy.');
									}
								}
							},
						});
						const kernel = createHttpKernel(dependencies);

						let competition: ReturnType<typeof newCompetition> | undefined;

						function newCompetition() {
							return {
								secondRead: latch(),
								firstChanged: latch(),
								releaseFirst: latch(),
								releaseSecond: latch(),
							};
						}

						async function pauseLookup(request: Request) {
							if (request.headers.get('x-race') === 'first') {
								await competition?.secondRead.promise;
							} else if (request.headers.get('x-race') === 'second') {
								competition?.secondRead.resolve();
								await competition?.releaseSecond.promise;
							}
						}

						const numeric = async (id: number, request: Request, ports: BusinessRequestPorts) => {
							const contender = request.headers.get('x-race') === 'second';

							if (contender) {
								contenderLookups++;
							}

							const retry = contender && contenderLookups > 1;

							if (retry && competing === 'cached snapshot') {
								return cached;
							}

							if (retry && competing === 'moved') {
								return null;
							}

							const key = retry && competing === 'changed target' ? 2 : id;

							const model = await ports.database.model(NumericEntry).find(key);

							if (retry && competing === 'mutated snapshot') {
								model?.set('name', 'original');
							} else if (contender && competing === 'cached snapshot') {
								cached = model;
							}

							await pauseLookup(request);

							return model;
						};

						const keyed = async (key: string, request: Request, ports: BusinessRequestPorts) => {
							if (request.headers.get('x-race') === 'second') {
								contenderLookups++;
							}

							const model = request.url.includes('/slug/')
								? await ports.database.model(KeyedEntry).where({ slug: key }).first()
								: await ports.database.model(KeyedEntry).find(key);

							await pauseLookup(request);

							return model;
						};

						const view = (_request: Request, model: Entry) => Response.json(model.toObject());

						let changes = 0;

						const mutate = async (
							request: Request,
							model: Entry,
							{ database: selected }: BusinessRequestPorts,
						) => {
							changes++;

							if (request.method === 'DELETE') {
								await model.delete();
							} else if (model instanceof NumericEntry && request.method === 'PUT') {
								// An alternative lookup in the action must use the lock-owning transaction.
								const alias = await selected.model(NumericEntry).findOrFail(model.id);

								await alias.update({ name: 'replaced' });
							} else {
								await model.update({ name: 'changed' });
							}

							if (request.headers.get('x-rollback')) {
								throw new ConflictError('roll back the write');
							}

							if (request.headers.get('x-race') === 'first') {
								competition?.firstChanged.resolve();
								await competition?.releaseFirst.promise;
							}

							return new Response(null, { status: 204 });
						};

						const viewRule = { resource: 'entry', action: 'view', etag: true } as const;

						const updateRule = {
							resource: 'entry',
							action: 'update',
							requireIfMatch: true,
						} as const;

						const deleteRule = {
							resource: 'entry',
							action: 'delete',
							requireIfMatch: true,
						} as const;

						const options = { auth: 'required', csrf: 'exempt' } as const;

						const numericRoutes = {
							GET: kernel.bindRecord(
								{ param: 'id', find: byId(numeric), authorization: viewRule },
								view,
								options,
							),
							HEAD: kernel.bindRecord(
								{ param: 'id', find: byId(numeric), authorization: viewRule },
								view,
								options,
							),
							PATCH: kernel.bindRecord(
								{ param: 'id', find: byId(numeric), authorization: updateRule },
								mutate,
								options,
							),
							PUT: kernel.bindRecord(
								{ param: 'id', find: byId(numeric), authorization: updateRule },
								mutate,
								options,
							),
							DELETE: kernel.bindRecord(
								{ param: 'id', find: byId(numeric), authorization: deleteRule },
								mutate,
								options,
							),
						};

						const keyedRoutes = {
							GET: kernel.bindRecord(
								{ param: 'key', keyType: 'string', find: byKey(keyed), authorization: viewRule },
								view,
								options,
							),
							HEAD: kernel.bindRecord(
								{ param: 'key', keyType: 'string', find: byKey(keyed), authorization: viewRule },
								view,
								options,
							),
							PATCH: kernel.bindRecord(
								{ param: 'key', keyType: 'string', find: byKey(keyed), authorization: updateRule },
								mutate,
								options,
							),
							DELETE: kernel.bindRecord(
								{ param: 'key', keyType: 'string', find: byKey(keyed), authorization: deleteRule },
								mutate,
								options,
							),
						};

						const server = Bun.serve({
							hostname: '127.0.0.1',
							port: 0,
							routes: bunRoutes({
								'/numeric/:id': numericRoutes,
								'/uuid/:key': keyedRoutes,
								'/slug/:key': keyedRoutes,
							}),
						});

						const send = (path: string, method: string, headers: Record<string, string> = {}) =>
							fetch(new URL(path, server.url), { method, headers });

						try {
							for (const [path, firstMethod, secondMethod, scenario, expected] of trials) {
								competing = scenario;
								await admin.unsafe('TRUNCATE numeric_entries, keyed_entries');
								await admin.unsafe(
									`INSERT INTO numeric_entries VALUES (1, 1, 'original'), (2, 1, 'alternate'); INSERT INTO keyed_entries VALUES ('${uuid}', 'things', 1, 'original');`,
								);

								if (workspaces) {
									await admin.unsafe(
										`INSERT INTO numeric_entries VALUES (1, 2, 'other'); INSERT INTO keyed_entries VALUES ('${uuid}', 'things', 2, 'other'), ('${otherUuid}', 'other', 2, 'other');`,
									);
									expect((await send('/slug/other', 'DELETE', { 'if-match': '*' })).status).toBe(
										404,
									);
								}

								const original = await send(path, 'GET');

								expect(original.status).toBe(200);
								const tag = original.headers.get('etag');

								assert.ok(tag);
								expect(tag).toMatch(/^"/);
								await original.text();

								const head = await send(path, 'HEAD', { 'if-none-match': `W/${tag}` });

								expect(head.status).toBe(304);
								expect(await head.text()).toBe('');
								expect((await send(path, 'PATCH', { 'if-match': `W/${tag}` })).status).toBe(412);
								expect(
									(await send(path, 'PATCH', { 'if-match': tag, 'if-none-match': `W/${tag}` }))
										.status,
								).toBe(412);
								expect((await send(path, 'PATCH')).status).toBe(412);
								expect(
									(await send(path, 'PATCH', { 'if-match': tag, 'x-rollback': 'true' })).status,
								).toBe(409);
								expect((await send(path, 'GET', { 'if-none-match': tag })).status).toBe(304);

								competition = newCompetition();
								changes = 0;
								contenderLookups = 0;
								contenderReauthorizations = 0;
								statements.length = 0;
								const first = send(path, firstMethod, { 'if-match': tag, 'x-race': 'first' });

								const replaced = { id: 1, workspace_id: 1, name: 'replaced' };

								const secondTag =
									scenario === 'stale'
										? tag
										: scenario === 'list'
											? `${tag}, ${etagFromModel(replaced)}`
											: '*';

								const second = send(path, secondMethod, {
									'if-match': secondTag,
									'x-race': 'second',
								});

								try {
									await Promise.race([
										competition.firstChanged.promise,
										first.then((response) =>
											assert.fail(
												`First write returned ${response.status} before changing the record`,
											),
										),
										second.then((response) =>
											assert.fail(
												`Second write returned ${response.status} before locking the row`,
											),
										),
									]);
									const started = performance.now();

									competition.releaseSecond.resolve();

									let waiting = false;

									while (!waiting && performance.now() - started < 1500) {
										const [activity] = await admin.unsafe(
											"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT%FOR UPDATE%') AS waiting",
										);

										waiting = activity.waiting;

										if (!waiting) {
											await Bun.sleep(2);
										}
									}

									expect(waiting).toBe(true);
									expect(changes).toBe(1);
								} finally {
									competition.secondRead.resolve();
									competition.releaseFirst.resolve();
									competition.releaseSecond.resolve();
									await Promise.allSettled([first, second]);
								}

								expect((await first).status).toBe(204);
								expect((await second).status).toBe(expected);
								expect(contenderLookups).toBe(scenario === 'stale' ? 1 : 2);
								expect(contenderReauthorizations).toBe(
									['wildcard', 'list', 'denied'].includes(scenario) ? 1 : 0,
								);
								expect(
									statements.filter((statement) => statement.includes('FOR UPDATE')),
								).toHaveLength(2);
								expect(
									statements.filter((statement) => /^(UPDATE|DELETE)/.test(statement)),
								).toHaveLength(expected === 204 ? 2 : 1);

								if (scenario === 'changed target') {
									expect(await admin.unsafe('SELECT name FROM numeric_entries WHERE id=2')).toEqual(
										[{ name: 'alternate' }],
									);
								}

								const current = await send(path, 'GET', { 'if-none-match': tag });

								expect(current.status).toBe(firstMethod === 'DELETE' ? 404 : 200);

								if (firstMethod !== 'DELETE') {
									expect(await current.json()).toMatchObject({
										name: firstMethod === 'PUT' && expected !== 204 ? 'replaced' : 'changed',
									});
									expect((await send(path, 'DELETE', { 'if-match': tag })).status).toBe(412);
								}

								if (workspaces) {
									expect(
										await admin.unsafe(
											'SELECT name FROM numeric_entries WHERE workspace_id=2 UNION ALL SELECT name FROM keyed_entries WHERE workspace_id=2',
										),
									).toEqual([{ name: 'other' }, { name: 'other' }, { name: 'other' }]);
								}
							}
						} finally {
							await server.stop(true);
						}
					},
				);
			} finally {
				await admin.close();
			}
		}, 'http_conditional');
	});
}

test('standalone bindings rebind full soft-deleted models in the lock-owning transaction', async () => {
	type Archive = { id: number; deleted_at: Date | null };

	let changeClass = false;

	class ArchivedEntry extends defineModel({
		table: 'archived_entries',
		fields: { id: field.number(), deleted_at: field.nullable(field.timestamp()) },
		softDeletes: true,
	}) {
		constructor(...args: ConstructorParameters<typeof Model<Archive, 'id'>>) {
			super(...args);

			if (changeClass && new.target === ArchivedEntry) {
				// biome-ignore lint/correctness/noConstructorReturn: a constructor that hands back another object is the case under test.
				return new DifferentEntry(...args);
			}
		}
	}

	class DifferentEntry extends ArchivedEntry {}

	const stored = { id: 1, deleted_at: new Date('2026-01-01T00:00:00Z') };

	const statements: string[] = [];

	await withIsolatedBoundDatabase(
		'http_archive',
		{
			definition: {
				models: [ArchivedEntry],
			},
			observe: ({ text }) => statements.push(text),
		},
		async (database) => {
			await database.execute({
				text: 'CREATE TABLE archived_entries (id INTEGER PRIMARY KEY, deleted_at TIMESTAMPTZ NULL)',
				params: [],
			});
			await database.execute({
				text: 'INSERT INTO archived_entries VALUES ($1, $2)',
				params: [stored.id, stored.deleted_at],
			});
			statements.length = 0;

			const Model = database.model(ArchivedEntry);

			const partial = Model.newFromTrustedRecord({ id: 1 });

			const entry = Model.hydrate(stored);

			let selected = partial;

			const handler = mock(
				async (_request: Request, model: ArchivedEntry, transaction?: TransactionSession) => {
					expect(transaction?.model(ArchivedEntry)).toBeDefined();
					expect(await model.forceDelete()).toBe(true);

					return new Response(null, { status: 204 });
				},
			);

			const route = bindRecord(
				{
					param: 'id',
					find: byId(async () => selected),
					authorization: { resource: 'archive', action: 'delete' },
				},
				handler,
				{
					auth: { resolve: async () => null },
					authorize: async () => {},
					etagEnabled: true,
				},
			);

			const served = enterTransport(route);

			const send = (tag: string) =>
				served(
					Object.assign(
						new Request('https://example.test/archive/1', {
							method: 'DELETE',
							headers: { 'if-match': tag },
						}),
						{ params: { id: '1' } },
					),
				);

			await expect(send(etagFromModel(partial))).rejects.toBeInstanceOf(PreconditionFailedError);
			expect(statements).toEqual([]);
			selected = entry;
			changeClass = true;
			await expect(send(etagFromModel(entry))).rejects.toThrow('Locked model does not match');
			expect(handler).not.toHaveBeenCalled();

			statements.length = 0;
			changeClass = false;
			expect((await send(etagFromModel(entry))).status).toBe(204);
			expect(statements).toHaveLength(2);
			expect(statements[0]).toContain('FOR UPDATE');
			expect(statements[0]).not.toContain('IS NULL');
			expect(statements[1]).toStartWith('DELETE');
			expect(handler).toHaveBeenCalledTimes(1);
			expect(await Model.withTrashed().first()).toBeNull();
		},
	);
});
