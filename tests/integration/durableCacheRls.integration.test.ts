import { expect, test } from 'bun:test';

import { SQL } from 'bun';

import { CacheRepository } from '#core/cache/repository';
import { SimpleCache } from '#core/cache/simpleCache';
import { service } from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import {
	type AfterCommitModelListener,
	modelEffects,
	type TransactionalModelListener,
} from '#core/database/definitions';
import { defineModel, field } from '#core/database/modelAuthoring';
import { enableWorkspaceRlsSql, RLS_HELPER_SQL } from '#core/workspace/enableWorkspaceRls';

import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { defined } from '../helpers/defined';
import { durableCacheListener } from '../helpers/durableCacheListener';
import { withJsonErrorHandling } from '../helpers/jsonErrors';
import { sessionSql } from '../helpers/nativePersistenceApplication';
import { createOperationsRole } from '../helpers/operationsRole';
import { withOutboxes } from '../helpers/outboxApplication';

class RecordModel extends defineModel({
	table: 'organization',
	fields: { id: field.number(), name: field.string(), workspace_id: field.number() },
}) {
	static $guarded = [];
	static $timestamps = false;
}

type Organization = { id: number; name: string; workspace_id: number };

const intent =
	createServiceToken<TransactionalModelListener<Organization, 'id'>>('test.rls.cache.intent');

const observed =
	createServiceToken<AfterCommitModelListener<Organization>>('test.rls.cache.observed');

const adminUrl = process.env.MIGRATION_DATABASE_URL;

const restrictedUrl = process.env.RLS_TEST_DATABASE_URL ?? process.env.APP_DATABASE_URL;

test.skipIf(!adminUrl || !restrictedUrl)(
	'durable generated cache listener: concurrent restricted-role HTTP requests, rollback and cache recovery',
	async () => {
		const name = `cache_outbox_${crypto.randomUUID().replaceAll('-', '')}`;

		const control = new SQL(postgresUrlOptions(defined(adminUrl)));

		let admin: SQL | undefined;

		let pool: SQL | undefined;

		let server: ReturnType<typeof Bun.serve> | undefined;

		let created = false;

		let operations: Awaited<ReturnType<typeof createOperationsRole>> | undefined;

		try {
			await control.unsafe(`CREATE DATABASE ${name}`);
			created = true;
			const a = new URL(defined(adminUrl));

			a.pathname = `/${name}`;
			const r = new URL(defined(restrictedUrl));

			r.pathname = `/${name}`;
			admin = new SQL(postgresUrlOptions(a.href));
			operations = await createOperationsRole(a.href);
			pool = new SQL({ ...postgresUrlOptions(r.href), max: 4 });
			const [role] = await pool.unsafe(
				'SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user',
			);

			expect(role.rolsuper || role.rolbypassrls).toBe(false);

			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(role.role)) {
				throw new Error('Invalid fixture role');
			}

			await createOutboxMigration('fixture', { rls: true }).up(admin);
			await admin.unsafe(
				'CREATE TABLE organization (id INTEGER PRIMARY KEY, name TEXT NOT NULL, workspace_id INTEGER NOT NULL)',
			);
			await admin.unsafe(RLS_HELPER_SQL);
			await admin.unsafe(enableWorkspaceRlsSql('organization'));
			await admin.unsafe(
				`GRANT SELECT,INSERT,UPDATE,DELETE ON organization,strata_outbox_event,strata_outbox_delivery TO "${role.role}"`,
			);
			const cache = new CacheRepository(new SimpleCache(60_000, 20));

			await cache.tags('organizations').remember('list', async () => 'old');
			let unavailable = true;

			const workspaces = [101, 102].map((id) => ({
				id,
				slug: `fixture-${id}`,
				plan: 'free' as const,
				region: 'eu' as const,
			}));

			const selectedAdmin = admin;

			const seen: number[] = [];

			await withOutboxes(
				[
					{
						listeners: [
							durableCacheListener(
								new Proxy(cache, {
									get(target, key) {
										if (unavailable) {
											throw Error('Cache outage fixture');
										}

										const value = Reflect.get(target, key, target);

										return typeof value === 'function' ? value.bind(target) : value;
									},
								}),
							),
						],
						resolveWorkspace: async (_selected, id) =>
							workspaces.find((workspace) => workspace.id === id) ?? null,
						retryDelayMs: 1,
					},
				],
				async (fixture) => {
					const outbox = fixture.outboxes[0];

					if (!outbox) {
						throw Error('Missing coordinator');
					}

					server = Bun.serve({
						port: 0,
						fetch: withJsonErrorHandling(async (request: Request) => {
							const url = new URL(request.url);

							const id = Number(url.searchParams.get('id'));

							const workspace = defined(workspaces[id % 2]);

							return fixture.transaction(async (selected) => {
								await selected
									.model(RecordModel)
									.create({ id, name: 'fixture', workspace_id: workspace.id });

								if (url.searchParams.has('fail')) {
									throw new Error('Business rollback fixture');
								}

								return Response.json({ workspace: workspace.id });
							}, workspace.id);
						}),
					});
					const origin = `http://localhost:${server.port}`;

					const responses = await Promise.all(
						[1, 2, 3, 4].map((id) => fetch(`${origin}/?id=${id}`)),
					);

					expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
					expect(seen.sort()).toEqual([101, 101, 102, 102]);
					expect((await fetch(`${origin}/?id=5&fail`)).status).toBe(500);
					expect(
						(await selectedAdmin.unsafe('SELECT COUNT(*)::integer AS count FROM organization'))[0]
							.count,
					).toBe(4);
					expect(
						(
							await selectedAdmin.unsafe(
								'SELECT COUNT(*)::integer AS count FROM strata_outbox_event',
							)
						)[0].count,
					).toBe(4);
					for (const workspace of workspaces) {
						await fixture.transaction(async (selected) => {
							const sql = sessionSql(selected);

							const [organizations] = await sql.unsafe<{ count: number }>(
								'SELECT COUNT(*)::integer AS count FROM organization',
							);

							expect(defined(organizations).count).toBe(2);
							expect(
								(await sql.unsafe('SELECT workspace_id FROM strata_outbox_event')).length,
							).toBe(2);
							expect(
								(
									await sql.unsafe<{ workspace_id: number }>(
										'SELECT workspace_id FROM strata_outbox_event',
									)
								).every((row) => Number(row.workspace_id) === workspace.id),
							).toBe(true);
						}, workspace.id);
					}

					expect(await outbox.processNext()).toBe(true);
					expect(
						(
							await selectedAdmin.unsafe(
								"SELECT COUNT(*)::integer AS count FROM strata_outbox_delivery WHERE attempts=1 AND status='pending'",
							)
						)[0].count,
					).toBe(1);
					unavailable = false;
					await Bun.sleep(10);
					for (let i = 0; i < 4; i++) {
						expect(await outbox.processNext()).toBe(true);
					}

					expect(await cache.get<string>('list')).toBeUndefined();
					expect(
						(
							await selectedAdmin.unsafe(
								"SELECT COUNT(*)::integer AS count FROM strata_outbox_delivery WHERE status='completed'",
							)
						)[0].count,
					).toBe(4);
				},
				{
					connection: { url: r.href, max: 8 },
					operations: { url: operations.url, max: 2 },
					workspaces: true,
					migrate: false,
					prepare: (bindings) => {
						const binding = bindings[0];

						if (!binding) {
							throw Error('Missing coordinator declaration');
						}

						return {
							models: [RecordModel],
							modelEffects: [
								modelEffects(RecordModel, [
									{ action: 'created', transactional: intent, afterCommit: observed },
								]),
							],
							services: [
								service(intent, {
									lifetime: 'application',
									dependencies: [binding.token] as const,
									create: (outbox) => (publication) =>
										outbox
											.publish(
												publication.session,
												'strata.cache.invalidate-tags',
												{ tags: ['organizations', 'reports'] },
												{ workspaceId: publication.row.workspace_id },
											)
											.then(() => undefined),
								}),
								service(observed, {
									lifetime: 'application',
									dependencies: [] as const,
									create: () => (row) => {
										seen.push(row.workspace_id);
									},
								}),
							],
						};
					},
				},
			);
		} finally {
			server?.stop(true);
			await pool?.close();
			await admin?.close();

			if (created) {
				await control.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
			}

			await operations?.drop();
			await control.close();
		}
	},
);
