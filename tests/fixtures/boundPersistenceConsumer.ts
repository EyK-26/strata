import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	type ApplicationAuthServices,
	type BootstrappedApp,
	defineApp,
} from '@getstrata/bootstrap/application';
import type { BusinessRouteHandler } from '@getstrata/bootstrap/persistenceContracts';
import * as Core from '@getstrata/core';
import { valueService } from '@getstrata/core/contracts/services';
import { createServiceToken } from '@getstrata/core/contracts/token';
import {
	defineModel,
	type ModelBinding,
	type ModelState,
} from '@getstrata/core/database/definitions';
import * as Models from '@getstrata/core/database/model';
import { Model } from '@getstrata/core/database/model';
import { defineTable } from '@getstrata/core/database/table';
import { TableQuery } from '@getstrata/core/database/tableQuery';
import { currentRequestMeta } from '@getstrata/core/http/requestMetaContext';
import { absoluteTemporarySignedUrl } from '@getstrata/core/http/signedUrl';
import { JobRegistry } from '@getstrata/core/queue/jobRegistry';
import {
	createIdentityQueue,
	createQueueHandoff,
	QueueHandoffError,
} from '@getstrata/core/queue/queueHandoff';
import {
	createFailedJobService,
	createSystemQueueServices,
} from '@getstrata/core/queue/queueServices';
import {
	RedisStreamsQueue,
	RedisStreamsWorker,
	streamDeadLetterKey,
	streamQueueKey,
} from '@getstrata/core/queue/redisQueue';
import { RedisClient, SQL } from 'bun';

/** The kernel is internal to the package: routes of a hand-composed server reach it by file. */
type Kernel = {
	route(
		handler: BusinessRouteHandler,
		options: { readonly auth?: 'required'; readonly signed?: boolean },
	): (request: Request) => Promise<Response>;
	dispose(): void;
};

const { createHttpKernel } = (await import(
	new URL(
		'../internal/httpKernel.js',
		import.meta.resolve('@getstrata/bootstrap/persistenceInvocation'),
	).href
)) as { createHttpKernel(dependencies: BootstrappedApp['context']['dependencies']): Kernel };

type Row = { id: number; title: string };
const Label = createServiceToken<string>('installed.bound.label');
class Note extends Model<Row, 'id'> {
	#memo: string;
	constructor(state: ModelState<Row>, binding: ModelBinding<Row, 'id'>, source?: Note) {
		super(state, binding);
		this.#memo = source ? source.#memo : 'private-constructor-state';
	}
	memo(): string {
		return this.#memo;
	}
}
const notes = defineTable<Row, 'id'>({
	name: 'installed_bound_notes',
	primaryKey: 'id',
	columns: ['id', 'title'],
});
const note = defineModel<Row, 'id', Note, readonly []>({
	name: 'InstalledBoundNote',
	table: notes,
	dependencies: [],
	attributes: { fillable: ['title'], timestamps: false },
	construct: (state, binding, source) => new Note(state, binding, source),
});

/** Installed type exclusions; deliberately never invoked. */
function excludedPublicAuthority() {
	// @ts-expect-error Internal native binding inspectors are not root public API.
	Core.getModelBinding;
	// @ts-expect-error The model base requires an explicit execution scope and definition.
	Model.find(1);
}
void excludedPublicAuthority;
assert.equal(Core.Model, Model);
assert.equal(Core.TableQuery, TableQuery);
assert.equal('getModelBinding' in Core, false);
assert.equal('createBoundModel' in Models, false);
for (const name of [
	'snapshotModelQuery',
	'BaseRepository',
	'RepositoryQuery',
	'getModelBinding',
	'modelFacade',
]) {
	assert.equal(name in Core, false);
	assert.equal(name in Models, false);
}
for (const specifier of [
	'#strata-orm-internal',
	'#strata-orm-runtime',
	'@getstrata/core/database/ormInternal',
	'@getstrata/core/database/modelRegistry',
	'@getstrata/core/database/modelQuery',
	'@getstrata/core/database/baseRepository',
	'@getstrata/core/dist/ormRuntime.js',
]) {
	await assert.rejects(
		import(specifier),
		'Package-private native artifacts must remain unreachable to external consumers',
	);
}
// Each application owns one database: the same table names exist once per application. The
// consumer creates the databases, roles and tables itself because it is copied out of the
// repository; each application boots through defineApp with row-level security.
const adminUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
assert.ok(adminUrl, 'The installed fixture requires a PostgreSQL administrator URL.');
const redisUrl = process.env.REDIS_URL;
assert.ok(redisUrl, 'Packed queue proof requires the configured local Redis fixture');
const control = new SQL({ url: adminUrl, database: new URL(adminUrl).pathname.slice(1), max: 1 });
const suffix = `${process.pid}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
const roles = {
	runtime: { name: `strata_b2_run_${suffix}`, password: crypto.randomUUID().replaceAll('-', '') },
	operations: {
		name: `strata_b2_ops_${suffix}`,
		password: crypto.randomUUID().replaceAll('-', ''),
	},
};
const databases = ['one', 'two'].map((label) => {
	const random = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
	const name = `strata_b2_boundpersist_${process.pid}_${random}_test`;
	const as = (role: { name: string; password: string } | undefined) => {
		const url = new URL(adminUrl);

		url.pathname = `/${name}`;

		if (role) {
			url.username = role.name;
			url.password = role.password;
		}

		return url.href;
	};

	return {
		label,
		name,
		admin: as(undefined),
		runtime: as(roles.runtime),
		operations: as(roles.operations),
	};
});
/** Each application signs its URLs with its own secret; production requires 32 characters. */
const signingSecret = (label: string) => `installed-${label}-signed-url-secret-0123456789`;
const root = await mkdtemp(join(tmpdir(), 'strata-bound-application-'));
const booted: BootstrappedApp[] = [];
try {
	await control.unsafe(
		`CREATE ROLE ${roles.runtime.name} LOGIN PASSWORD '${roles.runtime.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
	);
	await control.unsafe(
		`CREATE ROLE ${roles.operations.name} LOGIN PASSWORD '${roles.operations.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS`,
	);
	for (const database of databases) {
		await control.unsafe(`CREATE DATABASE ${database.name} TEMPLATE template0`);
		await control.unsafe(`REVOKE TEMPORARY ON DATABASE ${database.name} FROM PUBLIC`);
		const owner = new SQL({ url: database.admin, max: 1 });
		try {
			await owner.unsafe(
				'CREATE TABLE failed_job (id SERIAL PRIMARY KEY,job_name TEXT,job_id TEXT,handoff TEXT,delivery_key TEXT UNIQUE,payload TEXT,exception TEXT,failed_at TIMESTAMPTZ)',
			);
			await owner.unsafe('CREATE TABLE installed_bound_notes (id SERIAL PRIMARY KEY, title TEXT)');
			for (const role of [roles.runtime.name, roles.operations.name]) {
				await owner.unsafe(`GRANT CONNECT ON DATABASE ${database.name} TO ${role}`);
				await owner.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
				await owner.unsafe(
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
				);
				await owner.unsafe(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
			}
		} finally {
			await owner.close();
		}
	}
	for (const { label, runtime, operations } of databases) {
		const app = defineApp({
			root,
			database: () => ({ url: runtime, max: 2 }),
			models: [note],
			migrate: async () => {},
			outbox: { listeners: [] },
			tenancy: 'rls',
			frontend: 'api',
			discovery: { modules: [], jobs: [], listeners: [] },
			auth: {
				token: createServiceToken<ApplicationAuthServices>(`installed.bound.auth.${label}`),
				create: () => ({
					metadata: () => ({
						authenticate: async () => ({
							status: 'authenticated',
							user: { isActive: true, authVersion: 0, id: label === 'one' ? 1 : 2, role: 'member' },
							credentialSource: 'session',
						}),
						memberships: async () => [],
						userTenantId: async () => (label === 'one' ? 1 : 2),
						tenant: async (id) => ({ id, slug: label }),
					}),
					config: {
						signatureSecret: signingSecret(label),
						sessionCookie: { cookieName: `installed_${label}_session`, production: true },
						passwordConfirmation: {
							secret: `installed-${label}-confirmation-secret`,
							cookieName: `installed_${label}_confirm`,
							ttlSeconds: 60,
						},
					},
				}),
			},
		});
		booted.push(
			await app.createApp({
				services: [valueService(Label, label)],
				environment: {
					APP_ENV: 'production',
					// These two platform relations belong to the isolated application database.
					RLS_UNISOLATED_TABLES: 'failed_job,installed_bound_notes',
					APP_URL: 'https://installed.test',
					DATABASE_URL: runtime,
					OPERATIONS_DATABASE_URL: operations,
					CACHE_DRIVER: 'array',
					QUEUE_DRIVER: 'sync',
					SCHEDULER_DRIVER: 'disabled',
					SESSION_SECRET: `installed-${label}-session-secret-${'s'.repeat(32)}`,
					SIGNED_URL_SECRET: signingSecret(label),
					AUTH_DEV_HEADERS: 'false',
					TOKEN_HASH_PEPPER: 'p'.repeat(32),
					CSRF_COOKIE_NAME: `installed_${label}_csrf`,
					MAIL_DRIVER: 'smtp',
					MAIL_HOST: 'smtp.installed.test',
					MAIL_FROM: 'noreply@installed.test',
				},
			}),
		);
	}
	const kernels = booted.map((app) => createHttpKernel(app.context.dependencies));
	const labels = await Promise.all(
		booted.map((app) => app.application.run((scope) => scope.resolve(Label))),
	);
	try {
		const sources = await Promise.all(
			booted.map((context, index) =>
				context.invoke({ kind: 'command' }, async ({ database }) => {
					assert.equal(database.connection('main'), database);

					assert.deepEqual(
						await createFailedJobService(database).listRecent(),
						[],
						'Installed queue service must use the selected application database',
					);
					const entity = await database.model(note).create({ title: `${labels[index]}:command` });
					assert.ok(entity instanceof Model);

					entity.setLoaded('old', { forbidden: 'loaded source authority' });
					return entity;
				}),
			),
		);
		for (const [index, context] of booted.entries()) {
			const source = sources[index];
			assert.ok(source);
			await context.invoke({ kind: 'command' }, ({ database }) =>
				database.transaction(async (child) => {
					const rebound = child.model(note).bind(source);
					assert.equal(rebound.memo(), 'private-constructor-state');
					assert.equal(rebound.loaded('old'), undefined);

					await rebound.update({ title: `${labels[index]}:rebound` });
				}),
			);
			const foreignSource = sources[1 - index];
			assert.ok(foreignSource);
			await context.invoke({ kind: 'command' }, ({ database }) => {
				assert.throws(() => database.model(note).bind(foreignSource));
			});
			const kernel = kernels[index];
			assert.ok(kernel);
			const response = await kernel.route(
				async (_request, ports) => {
					assert.ok(currentRequestMeta().resolveCsrfToken?.());
					const label = labels[index];
					const entity = await ports.database.model(note).create({ title: `${label}:http` });
					return Response.json({ label, memo: entity.memo() });
				},
				{ auth: 'required' },
			)(new Request('http://installed.test/notes', { headers: { accept: 'application/json' } }));
			assert.equal(response.status, 200);
			assert.ok(
				response.headers
					.get('set-cookie')
					?.startsWith(`__Host-installed_${index === 0 ? 'one' : 'two'}_csrf=`),
			);
			assert.ok(response.headers.get('set-cookie')?.includes('; Secure'));
			assert.ok(response.headers.get('set-cookie')?.includes('; Path=/;'));
			assert.doesNotMatch(response.headers.get('set-cookie') ?? '', /;\s*domain=/i);
			assert.deepEqual(await response.json(), {
				label: index === 0 ? 'one' : 'two',
				memo: 'private-constructor-state',
			});
			const rows = await context.invoke({ kind: 'command' }, ({ database }) =>
				database.table(notes).orderBy({ column: 'id', direction: 'asc' }).get(),
			);
			const label = index === 0 ? 'one' : 'two';
			assert.deepEqual(
				rows.map((row) => row.title),
				[`${label}:rebound`, `${label}:http`],
			);
		}
		const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const overlap = await Promise.all(
			kernels.map((kernel, index) => {
				const label = index === 0 ? 'one' : 'two';
				const signed = absoluteTemporarySignedUrl(
					'/signed-overlap',
					60,
					{},
					'https://installed.test',
					signingSecret(label),
				);
				return kernel.route(
					async (_request, ports) => {
						assert.equal((await ports.auth.requireUser()).id, index + 1);
						assert.equal(ports.established.tenant?.slug, label);
						const own = entered[index];
						const other = entered[1 - index];
						assert.ok(own && other);
						own.resolve();
						await other.promise;
						return Response.json({
							label: labels[index],
							titles: (await ports.database.table(notes).get()).map((row) => row.title),
						});
					},
					{ signed: true },
				)(new Request(signed, { headers: { accept: 'application/json' } }));
			}),
		);
		for (const [index, response] of overlap.entries()) {
			const label = index === 0 ? 'one' : 'two';
			assert.equal(response.status, 200);
			const body = (await response.json()) as { label: string; titles: string[] };
			assert.equal(body.label, label);
			assert.equal(
				body.titles.every((title: string) => title.startsWith(`${label}:`)),
				true,
			);
			const kernel = kernels[index];
			assert.ok(kernel);
			const wrong = absoluteTemporarySignedUrl(
				'/signed-overlap',
				60,
				{},
				'https://installed.test',
				signingSecret(index === 0 ? 'two' : 'one'),
			);
			const denied = await kernel.route(
				async () => {
					throw new Error('Foreign application signature must not enter handler');
				},
				{ signed: true },
			)(new Request(wrong, { headers: { accept: 'application/json' } }));
			assert.equal(denied.status, 403);
		}
		// Root workers must catch the same canonical admission error thrown by granular services.
		assert.equal((Core as Record<string, unknown>).QueueHandoffError, QueueHandoffError);
		const queueApp = booted[0];
		assert.ok(queueApp);
		const queueLabel = labels[0];
		const redis = new RedisClient(redisUrl);
		try {
			for (const [Producer, Worker] of [
				[Core.RedisStreamsQueue, RedisStreamsWorker],
				[RedisStreamsQueue, Core.RedisStreamsWorker],
			] as const) {
				const keys = ['high', 'default', 'low'].map(
					(name) => `strata:packed-handoff:${crypto.randomUUID()}:${name}`,
				) as [string, string, string];
				const handoff = createQueueHandoff({
					key: new Uint8Array(32).fill(19),
					audience: 'packed-queue',
				});
				const services = createSystemQueueServices(queueApp.invoke, {
					handoff,
					resolveTenant: async (id) => ({ id, slug: 'packed' }),
				});
				const registry = new JobRegistry();
				let factories = 0;
				let handled = 0;
				class PackedJob extends Core.Job {
					async handle(_payload: object, context?: import('@getstrata/core/queue').JobContext) {
						handled++;
						assert.deepEqual(context?.actor, { kind: 'principal', claims: { id: 7 } });
						assert.deepEqual(context?.tenant, { id: 1, slug: 'packed' });
						assert.equal(context?.database, undefined);
						assert.ok(context?.withTenantDatabase);
						await context.withTenantDatabase(async (database) => {
							assert.equal(queueLabel, 'one');

							const [scope] = await database.execute<{ tenant: string }>({
								text: "SELECT current_setting('app.tenant_id') AS tenant",
								params: [],
							});
							assert.equal(scope?.tenant, '1');
						});
					}
				}
				registry.register('packed-job', () => {
					factories++;
					return new PackedJob();
				});
				const job = registry.track('packed-job', new PackedJob());
				const queue = new Producer(redisUrl, registry, keys);
				const worker = new Worker(
					redisUrl,
					services,
					registry,
					0,
					keys,
					{ maxAttempts: 1, backoffMs: 0 },
					300,
				);
				try {
					const identity = {
						actor: { kind: 'principal' as const, claims: { id: 7 } },
						tenant: { id: 1 },
					};
					let producer: ReturnType<typeof createIdentityQueue> | undefined;
					await queueApp.application.run({ kind: 'request', ...identity }, () => {
						producer = createIdentityQueue(queue, registry, handoff, identity);
					});
					assert.ok(producer);
					await producer.dispatch(job, {});
					assert.equal(await worker.processNext(), true);
					assert.equal(factories, 1);
					assert.equal(handled, 1);
					for (const envelope of [
						{ name: 'packed-job', jobId: 'packed-unsigned', attempts: 0, payload: {} },
						{
							name: 'packed-job',
							jobId: 'packed-changed',
							attempts: 0,
							payload: { changed: true },
							handoff: handoff.seal('packed-job', {}, identity),
						},
						{
							name: 'packed-job',
							jobId: 'packed-foreign',
							attempts: 0,
							payload: {},
							handoff: createQueueHandoff({
								key: new Uint8Array(32).fill(19),
								audience: 'other-application',
							}).seal('packed-job', {}, identity),
						},
					]) {
						await redis.send('XADD', [
							streamQueueKey(keys[1]),
							'*',
							'payload',
							JSON.stringify(envelope),
						]);
						assert.equal(await worker.processNext(), true);
					}
					assert.equal(factories, 1);
					assert.equal(handled, 1);
					assert.equal(Number(await redis.send('XLEN', [streamDeadLetterKey(keys[1])])), 3);
					assert.deepEqual(await services.listRecent(), []);
				} finally {
					worker.close();
					queue.close();
					for (const key of keys)
						await redis.del(
							streamQueueKey(key),
							`${streamQueueKey(key)}:retries`,
							streamDeadLetterKey(key),
						);
				}
			}
		} finally {
			redis.close();
		}
		console.log(
			JSON.stringify({
				canonicalClasses: true,
				packedQueueHandoff: true,
				privateArtifactsHidden: true,
				privateStateBind: true,
				definitionIsolation: true,
				actualCommandAndHttp: true,
				overlappingHttpAndAppSecrets: true,
				paths: [
					import.meta.resolve('@getstrata/core'),
					import.meta.resolve('@getstrata/core/database/model'),
					import.meta.resolve('@getstrata/core/database/tableQuery'),
					import.meta.resolve('@getstrata/core/database/definitions'),
					import.meta.resolve('@getstrata/bootstrap/application'),
					import.meta.resolve('@getstrata/bootstrap/persistenceInvocation'),
				],
			}),
		);
	} finally {
		kernels.forEach((kernel) => {
			kernel.dispose();
		});
	}
} finally {
	for (const app of booted) {
		assert.equal((await app.application.stop()).successful, true);
	}
	for (const database of databases) {
		await control.unsafe(`DROP DATABASE IF EXISTS ${database.name} WITH (FORCE)`);
	}
	for (const role of [roles.runtime.name, roles.operations.name]) {
		await control.unsafe(`DROP ROLE IF EXISTS ${role}`);
	}
	await control.close();
	await rm(root, { recursive: true, force: true });
}
