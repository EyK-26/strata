import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { RedisClient, SQL } from 'bun';

import { defineDurableListener, defineObserver } from '#bootstrap/listeners';
import {
	CACHE_TOKEN,
	EVENTS_TOKEN,
	MAIL_TOKEN,
	QUEUE_TOKEN,
	STORAGE_TOKEN,
} from '#core/contracts/serviceTokens';
import {
	resourceService,
	service,
	type ServiceDeclaration,
	valueService,
} from '#core/contracts/services';
import { createServiceToken } from '#core/contracts/token';
import { DB } from '#core/database/model';
import { defineAccountModel, field } from '#core/database/modelAuthoring';
import { Notification } from '#core/notifications/index';
import { Job } from '#core/queue/index';
import * as queueFactory from '#core/queue/queueFactory';
import { safeFetch } from '#core/security/safeFetch';

import { buildApplication, defineApplication } from '../../src/bootstrap/application/definition';
import { defineAuth } from '../../src/bootstrap/auth/accounts';
import { defineJob } from '../../src/bootstrap/jobs';
import { defineEventListener } from '../../src/bootstrap/listeners';
import * as moduleServices from '../../src/bootstrap/moduleServices';
import { APPLICATION_INVOKE, createModuleServices } from '../../src/bootstrap/moduleServices';
import { resolveLoginRateLimit, resolveRegisterRateLimit } from '../../src/bootstrap/rateLimit';
import { defineRoutes, del, get, type ModuleServices, post } from '../../src/bootstrap/routes';
import { useApplication } from '../../src/bootstrap/testing';
import { prepareTestDatabase } from '../../src/bootstrap/testing/database';
import { applicationForFile } from '../../src/bootstrap/testing/sharing';
import { errorLine } from '../../src/bootstrap/testing/start';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { encryptionKeyring } from '../helpers/encryptionKeyring';
import { observed, Plan, Project } from '../helpers/harnessProject';
import { inProcess } from '../helpers/openServer';
import { testDatabase as scratchDatabase } from '../helpers/testDatabase';

const handled: string[] = [];

const ran: string[] = [];

/** What the `database` channel and the application's own channel were asked to deliver. */
const notified: string[] = [];

class Welcome extends Notification {
	override via() {
		return ['mail', 'database', 'pager'];
	}

	override toMail() {
		return { subject: 'Welcome', body: 'Hello' };
	}

	override toDatabase() {
		return { type: 'welcome', title: 'Welcome', body: 'Hello' };
	}
}

class Failing extends Notification {
	override via() {
		return ['pager', 'broken', 'mail'];
	}

	override toMail() {
		return { subject: 'Never', body: 'Hello' };
	}
}

/** As an author sends one: from a job, which is published after the commit. */
const Notify = defineJob({
	name: 'harness.notify',
	async handle(payload: { userId: number }, _context, { notifications }) {
		await notifications.send({ id: payload.userId, email: 'notified@example.test' }, new Welcome());
	},
});

const links: string[] = [];

/** The services of the application under test, for a handler that makes a link. */
let signing: ModuleServices;

const Invite = defineJob({
	name: 'harness.invite',
	async handle(payload: { id: number }, _context, { signedUrl }) {
		links.push(
			await signedUrl('api.download', {
				params: { id: payload.id },
				query: { as: 'pdf' },
				expiresIn: 60,
			}),
		);
	},
});

class Greet extends Job<{ name: string }> {
	static override readonly jobName = 'harness.greet';

	async handle(payload: { name: string }): Promise<void> {
		handled.push(payload.name);
	}
}

class Idle extends Job<Record<string, never>> {
	static override readonly jobName = 'harness.idle';

	async handle(): Promise<void> {}
}

/** The databases and roles of one describe block, made before the harness reads them. */
function testDatabase(rls: boolean) {
	const database = scratchDatabase('harness');

	const root = mkdtempSync(join(tmpdir(), 'strata-harness-'));

	const environment = {
		APP_ENV: 'test',
		OTEL_SDK_DISABLED: 'true',
		// Left to the definition's name.
		APP_NAME: '',
		APP_KEY_PREFIX: '',
		SESSION_SECRET: 'harness-session-secret-of-sufficient-length',
		SIGNED_URL_SECRET: 'harness-signing-secret-of-sufficient-length',
		TENANT_DEV_HEADERS: rls ? 'true' : '',
		TOKEN_HASH_PEPPER: 'harness-token-pepper-of-sufficient-length',
		KMS_ENCRYPTION_KEYRING: encryptionKeyring(),
		...database.urls,
		TEST_OPERATIONS_DATABASE_URL: rls ? database.urls.TEST_OPERATIONS_DATABASE_URL : '',
	};

	const migration = (file: string, source: string) =>
		writeFile(join(root, 'src/db/migrations', file), source);

	const framework = (path: string) => JSON.stringify(resolve(import.meta.dir, '../../src', path));

	return {
		root,
		server: database.server,
		environment,
		async create() {
			await mkdir(join(root, 'src/db/migrations'), { recursive: true });
			// Discovery looks for it; the definition itself is passed to the harness.
			await writeFile(join(root, 'src/app.ts'), '');
			await migration(
				'0001_framework.ts',
				`import { createFrameworkSchemaMigration } from ${framework('core/database/migrations/runner.ts')};
export default createFrameworkSchemaMigration('0001_framework', { rls: ${rls} });`,
			);
			await migration(
				'0002_accounts.ts',
				`import { createAccountSchemaMigration } from ${framework('bootstrap/auth/accountSchema.ts')};
export default createAccountSchemaMigration('0002_accounts', { rls: ${rls} });`,
			);
			await migration(
				'0003_projects.ts',
				`import { defineMigration } from ${framework('core/database/migrations/runner.ts')};
export default defineMigration({
	name: '0003_projects',
	up(schema) {
		schema.${rls ? 'createTenantTable' : 'create'}('projects', (table) => {
			table.id();
			table.string('name', 255);
			table.text('note').nullable();
		});
		schema.create('plans', (table) => {
			table.id();
			table.string('name', 255);
			table.string('label', 255).nullable();
		});
	},
	down() {},
});`,
			);
			await database.create();
		},
		async drop() {
			await database.drop();
			await rm(root, { recursive: true, force: true });
		},
	};
}

class User extends defineAccountModel({ fields: { tenant_id: field.number() } }) {}

class Plain extends defineAccountModel({ fields: {} }) {}

const refusing = defineObserver(Project, {
	created(project) {
		if (project.get('name') === 'Refused') {
			throw new Error('not wanted');
		}
	},
});

function definition(rls: boolean) {
	return defineApplication({
		name: 'harness',
		tenancy: rls ? 'rls' : undefined,
		// Each workspace of a test is served on the subdomain its slug names.
		...(rls ? { tenants: { subdomains: true } } : {}),
		auth: defineAuth({
			model: rls ? User : Plain,
			guards: ['session', 'api'],
			encryptEmail: rls,
			// An application with workspace grants admits only members to a workspace.
			...(rls ? { workspaceGrants: { owner: [], admin: [], member: ['greetings:read'] } } : {}),
		}),
		notifications: {
			database: {
				async create({ userId }) {
					notified.push(`database ${userId}`);

					return {};
				},
			},
			channels: {
				pager: { send: async () => void notified.push('pager') },
				broken: {
					send: async () => {
						throw new Error('the pager service is down');
					},
				},
			},
		},
		// A table every workspace shares.
		runtimeGrants: {
			plans: { privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], shared: true },
		},
		register: {
			models: [Project, Plan],
			// The other applications leave src/observers to discovery.
			...(rls ? { observers: [refusing] } : {}),
			listeners: [
				defineEventListener('harness.welcome', async (recipient, _context, services) => {
					await services.notifications.send(
						recipient as { id: number; email: string },
						new Welcome(),
					);
				}),
				defineEventListener('harness.said', (payload) => void handled.push(`event ${payload}`)),
				defineDurableListener({
					name: 'harness.stored',
					event: 'harness.stored',
					handle: () => void handled.push('stored'),
				}),
			],
			modules: [
				{
					name: 'greetings',
					...(rls ? {} : { abilities: { member: ['greetings:read'] } }),
					jobs: [Greet, Idle, Notify, Invite],
					schedule(schedule) {
						schedule.task('17 * * * *', 'greetings.hourly', async () => {
							ran.push('hourly');
						});
					},
				},
			],
		},
		throttles: {
			api: {
				quota: ({ request, maxAttempts }) => (request.headers.has('x-exhausted') ? 0 : maxAttempts),
			},
			pings: { maxAttempts: 2, decaySeconds: 60 },
		},
		routes: {
			api: defineRoutes({
				ping: get('/ping', () => Response.json({}), { throttle: 'pings' }),
				boom: get(
					'/boom',
					() => {
						throw new Error('the wiring is loose');
					},
					{},
				),
				moved: get(
					'/moved',
					() =>
						new Response(null, {
							status: 303,
							headers: { location: '/', 'set-cookie': 'other_form=x; Path=/' },
						}),
					{},
				),
				gone: get(
					'/gone',
					() => new Response(null, { status: 303, headers: { location: '/' } }),
					{},
				),
				notes: post('/notes', () => Response.json({ stored: true }, { status: 201 }), {
					auth: 'required',
				}),
				greetings: get('/greetings', () => Response.json({}), {
					auth: 'required',
					ability: 'greetings:read',
				}),
				download: get('/download/:id', ({ params }) => Response.json({ id: params.id }), {
					signed: true,
				}),
				remove: del('/download/:id', () => Response.json({ removed: true }), { signed: true }),
				invite: get(
					'/invite/:id',
					async ({ params }) => {
						const id = Number(params.id);

						await signing.queue.dispatch(new Invite(), { id });

						return Response.json({
							inRequest: await signing.signedUrl('api.download', {
								params: { id },
								expiresIn: 60,
							}),
						});
					},
					{},
				),
				record: get(
					'/records/:id',
					async ({ params }) =>
						Response.json({ name: (await Project.find(Number(params.id)))?.get('name') ?? null }),
					{ signed: true },
				),
				projects: get('/projects/:id', ({ params }) => Response.json({ id: params.id }), {
					auth: 'required',
				}),
				account: get('/account', ({ user }) => Response.json({ id: user.id }), {
					auth: 'account',
				}),
				rename: post(
					'/projects/:id/rename',
					async ({ params }) => {
						const project = await Project.findOrFail(Number(params.id));

						await DB.transaction(() => project.update({ name: 'Renamed' }));
						// The same record, after the transaction that wrote it.
						await project.update({ note: 'after' });

						return Response.json({ name: project.get('name') });
					},
					{ auth: 'required' },
				),
			}),
		},
	});
}

/** A record follows the model scope it is used in, so it is not tied to the one that read it. */
function recordsAcrossTransactions(app: ReturnType<typeof useApplication>): void {
	const make = () => app.run(() => Project.create({ name: 'Roof', note: null }));

	const stored = (id: number) => app.run(async () => (await Project.findOrFail(id)).data);

	test('a record read before a transaction is written inside it, in a request', async () => {
		const project = await make();

		(await app.actingAs(await app.user()).post(`/api/v1/projects/${project.id}/rename`, {}))
			.assertOk()
			.assertJson({ name: 'Renamed' });
		expect(await stored(project.id)).toMatchObject({ name: 'Renamed', note: 'after' });
	});

	test('a record is written in nested and parallel transactions and rolls back with them', async () => {
		const { id } = await make();

		await app.run(async () => {
			const project = await Project.findOrFail(id);

			await DB.transaction(() => DB.transaction(() => project.update({ name: 'Nested' })));
			await expect(
				DB.transaction(async () => {
					await project.update({ note: 'undone' });
					throw new Error('stop');
				}),
			).rejects.toThrow('stop');
			// The record is as the database is: the write that rolled back is pending again.
			expect(project.isDirty('note')).toBe(true);
			await project.refresh();
			await Promise.all([
				DB.transaction(() => project.update({ note: 'one' })),
				expect(DB.transaction(() => project.update({ note: 'two' }))).rejects.toThrow(),
			]);
			await DB.transaction(() => project.delete());
		});
		await app.assertDatabaseCount('projects', 0);
	});

	test('a record of a finished transaction or an earlier scope stays usable', async () => {
		const { id } = await make();

		const inside = await app.run(() => DB.transaction(() => Project.findOrFail(id)));

		await app.run(async () => {
			await inside.update({ name: 'Later' });
			await DB.transaction(() => {
				inside.set('note', 'set');

				return inside.save();
			});
			expect((await DB.transaction(() => inside.fresh()))?.get('note')).toBe('set');
		});
		expect(await stored(id)).toMatchObject({ name: 'Later', note: 'set' });
	});
}

/** `findByEmail` finds as sign-in does, whether or not addresses are encrypted. */
function accountsByEmail(
	app: ReturnType<typeof useApplication>,
	Account: typeof User | typeof Plain,
	sealed: boolean,
): void {
	test(`a notification reaches a user record, its address ${sealed ? 'encrypted' : 'in plain text'}`, async () => {
		notified.length = 0;
		const user = await app.user();

		await app.run(async () => {
			const record = await Account.findByEmail(user.email);

			await app.app.context.container.resolve(EVENTS_TOKEN).dispatch('harness.welcome', record);
		});

		expect(notified).toEqual([`database ${user.id}`, 'pager']);
		app.mail.assertSent((mail) => mail.to === user.email && mail.subject === 'Welcome');
		app.notifications.assertSentTimes(({ notification }) => notification instanceof Welcome, 1);
		app.notifications.assertNotSent(({ recipient }) => 'routeNotificationFor' in recipient);
	});

	test('a notification sent from a job waits for the commit, and is dropped with a rollback', async () => {
		notified.length = 0;
		await app.run(async () => {
			const queue = app.app.context.container.resolve(QUEUE_TOKEN);

			await expect(
				DB.transaction(async () => {
					await queue.dispatch(new Notify(), { userId: 7 });
					throw new Error('stop');
				}),
			).rejects.toThrow('stop');
			await DB.transaction(async () => {
				await queue.dispatch(new Notify(), { userId: 8 });
				expect(notified).toEqual([]);
			});
		});

		expect(notified).toEqual(['database 8', 'pager']);
		app.mail.assertSentTimes((mail) => mail.to === 'notified@example.test', 1);
	});

	test('a channel that fails keeps what was sent and skips the later channels', async () => {
		notified.length = 0;
		await app.run(async () => {
			const { notifications } = moduleServices.servicesOver((token) =>
				app.app.context.container.resolve(token),
			);

			await expect(
				notifications.send({ id: 1, email: 'later@example.test' }, new Failing()),
			).rejects.toThrow('the pager service is down');
		});

		expect(notified).toEqual(['pager']);
		app.mail.assertNotSent((mail) => mail.to === 'later@example.test');
	});

	test(`addresses with spaces or other alphabets, ${sealed ? 'encrypted' : 'in plain text'}`, async () => {
		const user = await app.user({ email: 'Ünï.Çode+tag@exämple.test' });

		await app.run(async () => {
			expect((await Account.findByEmail('  ÜNÏ.ÇODE+TAG@EXÄMPLE.TEST\n'))?.id).toBe(user.id);
			expect(await Account.findByEmail('uni.code+tag@example.test')).toBeNull();
			expect(await Account.findByEmail('ünï. çode+tag@exämple.test')).toBeNull();
		});
	});

	test(`a deleted account is not found by its address, ${sealed ? 'encrypted' : 'in plain text'}`, async () => {
		const user = await app.user();

		await app.run(async () => {
			const found = await Account.findByEmail(user.email);

			await found?.delete();
			expect(await Account.findByEmail(user.email)).toBeNull();
		});
	});

	test(`an account is found by its address, ${sealed ? 'encrypted' : 'in plain text'}`, async () => {
		const user = await app.user();

		await app.run(async () => {
			const found = await Account.findByEmail(`  ${user.email.toUpperCase()} `);

			expect(found?.id).toBe(user.id);
			expect(await Account.findByEmail('nobody@example.test')).toBeNull();
			// What a request left out, or sent as something else.
			for (const value of [undefined, null, 7, ['a@example.test'], '']) {
				expect(await Account.findByEmail(value as never)).toBeNull();
			}

			// Equality on the address works on the account model, encrypted or not.
			expect((await Account.where({ email: user.email }).first())?.id).toBe(user.id);
			expect((await Account.query().whereIn('email', [user.email]).get()).length).toBe(1);
			expect(await Account.where({ email: user.email }).update({ name: 'Moved' })).toBe(1);
		});
	});
}

/** A record read where no workspace is selected stays with the first one it loads rows of. */
function sharedRecords(
	app: ReturnType<typeof useApplication>,
	database: ReturnType<typeof testDatabase>,
): void {
	/** As a command without a workspace reads it. */
	const outside = <T>(work: () => Promise<T>) =>
		app.app.context.container.resolve(APPLICATION_INVOKE)(
			{ kind: 'command', actor: { kind: 'system', policy: 'test' } },
			({ database }) => DB.run(database, work),
		);

	const shared = async () => {
		await app.run(async () => {
			await Plan.create({ name: 'Roof' });
		});

		return outside(() => Plan.query().first() as Promise<Plan>);
	};

	const projects = (workspace: number) =>
		app.run(() => Project.create({ name: 'Roof', note: `of ${workspace}` }), { workspace });

	const refused = (from: number, to: number) =>
		`loaded or first used in workspace ${from} and cannot be used in workspace ${to}`;

	const twoWorkspaces = async () => {
		const { id: other } = await app.workspace('shared');

		await projects(1);
		await projects(other);

		return other;
	};

	const notes = (rows: readonly Project[] | undefined) => rows?.map((row) => row.get('note'));

	test('relations loaded in one workspace are not handed to another', async () => {
		const other = await twoWorkspaces();

		const plan = await shared();

		await app.run(async () => {
			await plan.loadMissing('projects');
			expect(notes(plan.loaded('projects'))).toEqual(['of 1']);
		});
		await app.run(
			async () => {
				await expect((async () => plan.loadMissing('projects'))()).rejects.toThrow(
					refused(1, other),
				);
				await expect((async () => plan.load('projects'))()).rejects.toThrow(refused(1, other));
				expect(() => plan.setLoaded('projects', [])).toThrow(refused(1, other));
			},
			{ workspace: other },
		);
	});

	test('of two requests sharing a record, the second workspace is refused', async () => {
		const other = await twoWorkspaces();

		const plan = await shared();

		const load = (workspace: number) =>
			app.run(
				async () => {
					await plan.load('projects');

					return notes(plan.loaded('projects'));
				},
				{ workspace },
			);

		const outcomes = await Promise.allSettled([load(1), load(other)]);

		// Whichever comes first holds the record; the other is refused, never handed its rows.
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
		for (const [index, outcome] of outcomes.entries()) {
			if (outcome.status === 'fulfilled') {
				expect(outcome.value).toEqual([`of ${index === 0 ? 1 : other}`]);
			}
		}
	});

	test('a record reached through a relation loaded without a workspace is held as well', async () => {
		const other = await twoWorkspaces();

		await shared();
		const plan = await outside(() => Plan.query().with('variants').first());

		const [variant] = plan?.loaded('variants') ?? [];

		await app.run(async () => {
			await variant?.loadMissing('projects');
		});
		await app.run(
			async () => {
				await expect((async () => plan?.loadMissing('variants.projects'))()).rejects.toThrow(
					refused(1, other),
				);
			},
			{ workspace: other },
		);
	});

	test('a shared record being written in one workspace is refused in another', async () => {
		const other = await twoWorkspaces();

		const plan = await shared();

		const owner = new URL(database.environment.TEST_MIGRATION_DATABASE_URL);

		owner.pathname = new URL(app.environment.TEST_DATABASE_URL ?? '').pathname;
		const admin = new SQL(postgresUrlOptions(owner.href));

		const locked = Promise.withResolvers<void>();

		const release = Promise.withResolvers<void>();

		const holder = admin.begin(async (sql) => {
			await sql.unsafe('SELECT 1 FROM plans FOR UPDATE');
			locked.resolve();
			await release.promise;
		});

		try {
			await locked.promise;
			const started = Promise.withResolvers<void>();

			const writing = app.run(async () => {
				const write = plan.update({ label: 'Slate' });

				started.resolve();
				await write;
			});

			await started.promise;
			await app.run(
				async () => {
					await expect((async () => plan.load('projects'))()).rejects.toThrow(refused(1, other));
				},
				{ workspace: other },
			);
			release.resolve();
			await writing;
		} finally {
			release.resolve();
			await holder;
			await admin.close();
		}
	});

	test('a relation query kept from one workspace reads nothing in another', async () => {
		const other = await twoWorkspaces();

		const plan = await shared();

		const kept = await app.run(async () => ({ query: plan.projects() }));

		await app.run(
			async () => {
				await expect((async () => kept.query.get())()).rejects.toThrow();
			},
			{ workspace: other },
		);
	});
}

describe('an application with tenancy, migrated by a role that is no superuser', () => {
	const database = testDatabase(true);

	beforeAll(database.create);

	const app = useApplication({
		app: definition(true),
		root: database.root,
		environment: database.environment,
	});

	afterAll(database.drop);

	recordsAcrossTransactions(app);
	accountsByEmail(app, User, true);

	test('a server starting without any workspace says which command creates one', async () => {
		const environment = { ...app.environment, PORT: '0' };

		const started = async () => {
			const lines: string[] = [];

			const composed = await buildApplication(definition(true), {
				root: database.root,
				environment,
			});

			const booted = await composed.boot({
				environment,
				mode: 'http',
				testing: { log: { write: (line: string) => void lines.push(line) } },
			});

			await booted.application.stop();

			return lines.filter((line) => line.includes('bun strata workspace:create')).length;
		};

		expect(await started()).toBe(0);
		const owner = new URL(database.environment.TEST_MIGRATION_DATABASE_URL);

		owner.pathname = new URL(app.environment.TEST_DATABASE_URL ?? '').pathname;
		const admin = new SQL(postgresUrlOptions(owner.href));

		try {
			await admin.unsafe('TRUNCATE tenant CASCADE');
		} finally {
			await admin.close();
		}

		expect(await started()).toBe(1);
	});

	test('the stored form of addresses is refused before any transport starts', async () => {
		await app.user({ workspace: await app.workspace('plain') });
		const owner = new URL(database.environment.TEST_MIGRATION_DATABASE_URL);

		owner.pathname = new URL(app.environment.TEST_DATABASE_URL ?? '').pathname;
		const admin = new SQL(postgresUrlOptions(owner.href));

		try {
			// The owner of the table writes past its policy only while it is not forced.
			await admin.unsafe('ALTER TABLE users NO FORCE ROW LEVEL SECURITY');
			await admin.unsafe("UPDATE users SET email = 'plain@example.test'");
		} finally {
			await admin.unsafe('ALTER TABLE users FORCE ROW LEVEL SECURITY');
			await admin.close();
		}

		const environment = {
			...app.environment,
			PORT: '0',
			REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6379',
		};

		const composed = await buildApplication(definition(true), {
			root: database.root,
			environment,
		});

		const serve = spyOn(Bun, 'serve');

		const worker = spyOn(queueFactory, 'createQueueWorker');

		try {
			for (const mode of ['http', 'worker', 'outbox-worker'] as const) {
				await expect(composed.boot({ environment, mode })).rejects.toThrow(
					'users.email holds addresses in plaintext',
				);
			}

			expect(serve).not.toHaveBeenCalled();
			expect(worker).not.toHaveBeenCalled();
		} finally {
			serve.mockRestore();
			worker.mockRestore();
		}
	});

	test('an account of another workspace is not found by its address', async () => {
		const outsider = await app.user({ workspace: await app.workspace('hidden') });

		await app.run(async () => {
			expect(await User.findByEmail(outsider.email)).toBeNull();
		});
	});

	sharedRecords(app, database);

	test('a hook that throws undoes its write only inside a transaction', async () => {
		await app.run(async () => {
			await expect(Project.create({ name: 'Refused', note: null })).rejects.toThrow('not wanted');
			await expect(
				DB.transaction(() => Project.create({ name: 'Refused', note: 'undone' })),
			).rejects.toThrow('not wanted');
		});
		await app.assertDatabaseHas('projects', { name: 'Refused', note: null });
		await app.assertDatabaseMissing('projects', { note: 'undone' });
	});

	test('a record of one workspace is refused in another, and can still be serialised', async () => {
		const project = await create(1);

		const { id: other } = await app.workspace('other');

		await app.run(
			async () => {
				const refused = `loaded or first used in workspace 1 and cannot be used in workspace ${other}`;

				await expect(project.update({ name: 'Moved' })).rejects.toThrow(refused);
				await expect(DB.transaction(() => project.delete())).rejects.toThrow(refused);
				await expect(project.fresh()).rejects.toThrow(refused);
				expect(() => project.set('name', 'Moved')).toThrow(refused);
				expect(project.toJSON()).toMatchObject({ name: 'Roof' });
			},
			{ workspace: other },
		);
		await app.assertDatabaseHas('projects', { id: project.id, name: 'Roof' });
	});

	const create = (workspace = 1) =>
		app.run(() => Project.create({ name: 'Roof', note: null }), { workspace });

	test('a guest is refused, and a signed-in member passes with a session cookie', async () => {
		(await app.get('/api/v1/auth/me')).assertUnauthorized();
		const user = await app.user({ name: 'Ada' });

		const client = app.actingAs(user);

		(await client.get('/api/v1/auth/me'))
			.assertOk()
			.assertJson({ email: user.email, workspace: { id: 1 } });
		(await client.post('/api/v1/notes', {})).assertCreated();
		// The definition's own defaults count, such as the prefix of the CSRF cookie.
		expect(app.environment.APP_KEY_PREFIX).toBe('harness');
		(await client.get(['api.projects', { id: 7 }])).assertOk().assertJsonPath('id', '7');
		await app.assertDatabaseHas('users', { id: user.id, is_admin: false });
		await app.assertDatabaseHas('workspace_memberships', { user_id: user.id, role: 'member' });
	});

	test('an account that is no member uses the account routes alone', async () => {
		const customer = await app.user({ role: null });

		await app.assertDatabaseHas('users', { id: customer.id });
		await app.assertDatabaseMissing('workspace_memberships', { user_id: customer.id });
		(await app.actingAs(customer).get('/api/v1/account'))
			.assertOk()
			.assertJson({ id: customer.id });
		(await app.actingAs(customer).post('/api/v1/notes', {})).assertForbidden();
	});

	test('the password of a created user signs in through the form of the API', async () => {
		const user = await app.user();

		(await app.post('/api/v1/auth/login', {})).assertInvalid('email', 'password');
		// A redirect that carries no refused form's errors is not a refusal.
		for (const path of ['/api/v1/moved', '/api/v1/gone']) {
			const redirected = await app.get(path);

			expect(() => redirected.assertInvalid('email')).toThrow('an error for "email"');
		}

		(await app.post('/api/v1/auth/login', user)).assertOk();
		(await app.get('/api/v1/auth/me')).assertOk();

		const chosen = await app.user({ password: 'Another-Horse-9!' });

		(await app.post('/api/v1/auth/login', chosen)).assertOk();
		expect(chosen.code()).toBeUndefined();
	});

	test('a suspended user, a revoked session and a missing ability are refused', async () => {
		const user = await app.user();

		const client = app.actingAs(user);

		(await client.get('/api/v1/auth/me')).assertOk();
		await app.run((db) =>
			db.execute({
				text: 'UPDATE users SET auth_version = auth_version + 1 WHERE id = $1',
				params: [user.id],
			}),
		);
		(await client.get('/api/v1/auth/me')).assertUnauthorized();

		const suspended = await app.user();

		const signedIn = app.actingAs(suspended);

		(await signedIn.get('/api/v1/auth/me')).assertOk();
		await app.run((db) =>
			db.execute({
				text: 'UPDATE users SET is_active = false WHERE id = $1',
				params: [suspended.id],
			}),
		);
		(await signedIn.get('/api/v1/auth/me')).assertUnauthorized();
		await expect(app.actingAs(suspended).get('/api/v1/auth/me')).rejects.toThrow(
			`User ${suspended.id} is suspended and cannot sign in.`,
		);
		const outsider = await app.user({ workspace: await app.workspace('elsewhere') });

		// A member's client is on the workspace's subdomain.
		(await app.actingAs(outsider).get('/api/v1/greetings')).assertOk();
		// The APP_URL host serves workspace 1, where the outsider holds no role.
		(await app.actingAs(outsider).get('/api/v1/auth/me', { headers: { host: 'test.local' } }))
			.assertOk()
			.assertJsonPath('workspace.id', 1)
			.assertJsonPath('workspace.role', null);
		(
			await app.actingAs(outsider).get('/api/v1/greetings', { headers: { host: 'test.local' } })
		).assertForbidden();

		const member = await app.user();

		const token = app.actingAs(member, { abilities: [] });

		(await token.get('/api/v1/greetings')).assertForbidden();
		(await app.actingAs(member).get('/api/v1/greetings')).assertOk();
		await expect(
			app.actingAs(member, { abilities: ['users:destroy-everything'] }).get('/api/v1/auth/me'),
		).rejects.toThrow('cannot be granted users:destroy-everything');
		await expect(app.actingAs({ id: 999_999 }).get('/api/v1/auth/me')).rejects.toThrow(
			'no user 999999',
		);
	});

	test('rows and reads stay in the workspace they belong to', async () => {
		const other = await app.workspace('other');

		const outsider = await app.user({ workspace: other });

		expect(outsider.workspaceId).toBe(other.id);
		await create(other.id);
		// Written through the model without a tenant, read through it in that workspace alone.
		expect(await app.run(() => Project.count(), { workspace: other.id })).toBe(1);
		expect(await app.run(() => Project.count())).toBe(0);
		await app.assertDatabaseHas('projects', { name: 'Roof', note: null }, { workspace: other });
		await app.assertDatabaseMissing('projects', { name: 'Roof' });
		await app.assertDatabaseCount('projects', 1, {}, { workspace: other.id });
		await expect(app.assertDatabaseHas('projects', { name: 'Roof' })).rejects.toThrow(
			'the table holds: nothing',
		);
		await expect(app.assertDatabaseMissing('projects', {}, { workspace: other })).rejects.toThrow(
			'Expected no row',
		);
		await expect(app.assertDatabaseCount('projects', 3)).rejects.toThrow('Expected 3 rows, not 0');
		await expect(app.assertDatabaseHas('projects; DROP', {})).rejects.toThrow(
			'not a table or column name',
		);
		await expect(app.assertDatabaseMissing('projects', { id: undefined })).rejects.toThrow(
			'Column "id" is undefined',
		);
		await expect(app.assertDatabaseCount('projects', 0, { name: undefined })).rejects.toThrow(
			'Column "name" is undefined',
		);
		await expect(app.assertDatabaseHas('projekts', {})).rejects.toThrow(
			'Table "projekts" does not exist.',
		);
		await expect(app.assertDatabaseHas('projects', { title: 'x' })).rejects.toThrow(
			'Column "title" does not exist in table "projects".',
		);
		await expect(app.assertDatabaseHas('projects', { id: 'x' })).rejects.toThrow(
			'cannot be stored or compared',
		);
		await expect(app.run(() => 1, { workspace: 404 })).rejects.toThrow(
			'Workspace 404 does not exist',
		);
	});

	test('administrators have a role in the workspace and a second factor, not the platform flag', async () => {
		for (const role of ['admin', 'owner'] as const) {
			const user = await app.user({ role });

			expect(user.code()).toMatch(/^\d{6}$/);
			(await app.actingAs(user).get('/api/v1/auth/me'))
				.assertOk()
				.assertJson({ platformRole: 'member' });
		}

		await expect(app.user({ role: 'admin', mfa: false })).rejects.toThrow(
			'verified address and MFA',
		);
		await expect(app.user({ role: 'owner', verified: false })).rejects.toThrow(
			'verified address and MFA',
		);
		await expect(app.user({ attributes: { is_admin: true } })).rejects.toThrow('not is_admin');
	});

	test('a link signed in a job is accepted by the signed route, and only as signed', async () => {
		await app.run(() =>
			app.app.context.container.resolve(QUEUE_TOKEN).dispatch(new Invite(), { id: 7 }),
		);

		const link = links.pop() ?? '';

		expect(link).toStartWith('http://test.local/api/v1/download/7?as=pdf&expires=');
		expect((await app.get(link)).assertOk().json).toEqual({ id: '7' });
		(await app.get(link.replace('/download/7', '/download/8'))).assertForbidden();
		(await app.get(link.replace('as=pdf', 'as=csv'))).assertForbidden();
		(await app.get('/api/v1/download/7')).assertForbidden();
	});

	test('a link is bound to the workspace it was made in', async () => {
		const other = await app.workspace('acme');

		const theirs = await app.run(() => Project.create({ name: 'Theirs', note: null }), {
			workspace: other,
		});

		const { signedUrl } = createModuleServices(app.app.context.dependencies);

		const record = () =>
			signedUrl('api.record', { params: { id: theirs.get('id') }, expiresIn: 60 });

		const here = await app.run(record);

		expect((await app.get(here)).assertOk().json).toEqual({ name: null });
		// Its subdomain is workspace 1 as well.
		(await app.get(here.replace('//test.local/', '//default.test.local/'))).assertOk();
		(await app.get(here.replace('//test.local/', '//acme.test.local/'))).assertForbidden();

		// Made in the other workspace, so on its subdomain.
		const there = await app.run(record, { workspace: other });

		expect(there).toStartWith(`http://acme.test.local/api/v1/records/${theirs.get('id')}?`);
		expect((await app.get(there)).assertOk().json).toEqual({ name: 'Theirs' });
		(await app.get(there.replace('//acme.', '//default.'))).assertForbidden();

		await expect(app.run(() => signedUrl('api.ping', { expiresIn: 60 }))).rejects.toThrow(
			'Route "api.ping" is not declared signed: true.',
		);
		await expect(record()).rejects.toThrow('inside a workspace');
		await expect(app.run(() => signedUrl('api.nothing', { expiresIn: 60 }))).rejects.toThrow(
			'Unknown route "api.nothing".',
		);
	});

	test('a link made for a GET route opens no other method of its path', async () => {
		const { signedUrl } = createModuleServices(app.app.context.dependencies);

		const read = await app.run(() =>
			signedUrl('api.download', { params: { id: 7 }, expiresIn: 60 }),
		);

		const remove = await app.run(() =>
			signedUrl('api.remove', { params: { id: 7 }, expiresIn: 60 }),
		);

		(await app.get(read)).assertOk();
		// The client sends each write as a browser would, so only the signature can refuse it.
		(await app.delete(read)).assertForbidden();
		expect((await app.delete(read)).json).toMatchObject({
			error: 'Invalid or expired signed URL.',
		});
		(await app.delete(remove)).assertOk();
		(await app.get(remove)).assertForbidden();

		// On another workspace's host, the origin is that of the link.
		const theirs = await app.run(
			() => signedUrl('api.remove', { params: { id: 7 }, expiresIn: 60 }),
			{ workspace: await app.workspace('acme') },
		);

		(await app.delete(theirs)).assertOk();
	});

	test('a subdomain serves the workspace its slug names, to visitors and members', async () => {
		const acme = await app.workspace('acme');

		const member = await app.user({ workspace: acme });

		(await app.actingAs(member).get('/api/v1/auth/me'))
			.assertOk()
			.assertJsonPath('workspace.id', acme.id);

		signing = createModuleServices(app.app.context.dependencies);

		for (const workspace of ['acme', acme.id, acme]) {
			const guest = app.visiting(workspace);

			const { inRequest } = (await guest.get(['api.invite', { id: 3 }])).assertOk().json as {
				inRequest: string;
			};

			// The request's host for its own link, the same subdomain for a job's.
			expect(inRequest).toStartWith('http://acme.test.local/api/v1/download/3?');
			expect(links.pop()).toStartWith('http://acme.test.local/api/v1/download/3?');
		}

		// The development header picks the workspace whatever the host, which then serves no link.
		const named = await app.get('/api/v1/invite/3', { headers: { 'x-tenant-id': `${acme.id}` } });

		expect((named.assertOk().json as { inRequest: string }).inRequest).toStartWith(
			'http://acme.test.local/',
		);
		links.pop();

		// A job is no request: workspace 1's link leads to the APP_URL host, whatever the request's.
		const first = await app.visiting('default').get('/api/v1/invite/3');

		expect((first.assertOk().json as { inRequest: string }).inRequest).toStartWith(
			'http://default.test.local/',
		);
		expect(links.pop()).toStartWith('http://test.local/');
		(await app.get('/api/v1/invite/3', { headers: { host: 'ACME.test.local' } })).assertOk();

		for (const host of [
			'missing.test.local',
			'a.acme.test.local',
			'ac_me.test.local',
			'acme.test',
		]) {
			(await app.get('/api/v1/ping', { headers: { host } })).assertForbidden();
		}

		await expect(app.visiting(404).get('/api/v1/ping')).rejects.toThrow(
			'Workspace 404 does not exist',
		);
		const owner = new URL(database.environment.TEST_MIGRATION_DATABASE_URL);

		owner.pathname = new URL(app.environment.TEST_DATABASE_URL ?? '').pathname;
		const admin = new SQL(postgresUrlOptions(owner.href));

		try {
			await admin.unsafe(`UPDATE tenant SET status = 'suspended' WHERE id = ${acme.id}`);
		} finally {
			await admin.close();
		}

		(await app.visiting('acme').get('/api/v1/ping')).assertForbidden();
	});

	test('a cookie form behind TLS offload is accepted from its own host alone', async () => {
		const member = await app.user({ workspace: await app.workspace('acme') });

		// The suite's runner sets credentials of its own services, which no production boot takes.
		const own = Object.entries(app.environment).filter(
			([name, value]) => process.env[name] !== value,
		);

		const environment = {
			...Object.fromEntries(own),
			APP_ENV: 'production',
			APP_URL: 'https://test.local',
			APP_DATABASE_URL: '',
			DATABASE_URL: app.environment.TEST_DATABASE_URL,
			OPERATIONS_DATABASE_URL: app.environment.TEST_OPERATIONS_DATABASE_URL,
			PORT: '0',
			HOST: '127.0.0.1',
			MAIL_DRIVER: 'smtp',
			MAIL_HOST: 'smtp.example.test',
			MAIL_FROM: 'noreply@example.test',
			REDIS_URL: '',
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
			STORAGE_DRIVER: 'local',
			API_TOKEN_DEFAULT_EXPIRY_DAYS: '30',
			// The proxy of the second half of this test is this machine.
			TRUSTED_PROXIES: '127.0.0.1',
			TRUST_FORWARDED_HOST: 'true',
			TENANT_DEV_HEADERS: '',
		};

		const composed = await buildApplication(definition(true), {
			root: database.root,
			environment,
		});

		const booted = await composed.boot({
			environment,
			mode: 'http',
		});

		try {
			assert(booted.mode === 'http');

			// TLS ends at the proxy, so the application is asked over http.
			const send = (path: string, headers: Record<string, string>, body?: unknown) =>
				fetch(`http://127.0.0.1:${booted.server.port}${path}`, {
					method: body === undefined ? 'GET' : 'POST',
					headers: { accept: 'application/json', 'content-type': 'application/json', ...headers },
					body: body === undefined ? undefined : JSON.stringify(body),
				});

			const cookies = (response: Response) =>
				response.headers.getSetCookie().map((value) => value.split(';')[0] ?? '');

			const token = (jar: readonly string[]) =>
				decodeURIComponent(/csrf=([^;]+)/.exec(jar.join('; '))?.[1] ?? '');

			const host = 'acme.test.local';

			const origin = 'https://acme.test.local';

			const first = cookies(await send('/api/v1/auth/csrf', { host }));

			const signedIn = await send(
				'/api/v1/auth/login',
				{ host, origin, cookie: first.join('; '), 'x-csrf-token': token(first) },
				{ email: member.email, password: member.password },
			);

			expect(signedIn.status).toBe(200);

			const jar = cookies(signedIn);

			const post = async (headers: Record<string, string>) =>
				(
					await send(
						'/api/v1/notes',
						{ host, cookie: jar.join('; '), 'x-csrf-token': token(jar), ...headers },
						{},
					)
				).status;

			expect(await post({ origin })).toBe(201);
			expect(await post({ origin: 'https://acme.test.local:443' })).toBe(201);

			const refused: Record<string, string>[] = [
				{ origin: 'https://other.test.local' },
				{ origin: 'https://test.local' },
				{ origin: 'http://acme.test.local' },
				{ origin: 'https://acme.test.local:8443' },
				{ origin: 'null' },
				{},
			];

			for (const headers of refused) {
				expect(await post(headers), JSON.stringify(headers)).toBe(403);
			}

			// A trusted proxy names the host, as it does for the workspace.
			const forwarded = { host: 'internal:3000', 'x-forwarded-host': host };

			expect(await post({ ...forwarded, origin })).toBe(201);
			expect(await post({ ...forwarded, origin: 'https://internal:3000' })).toBe(403);
			// The APP_URL host posts to no workspace, whatever it claims to have forwarded.
			expect(await post({ 'x-forwarded-host': 'test.local', origin: 'https://test.local' })).toBe(
				403,
			);
		} finally {
			await booted.application.stop();
		}
	});

	test('every test starts from the migrated database', async () => {
		await app.assertDatabaseCount('projects', 0);
		await app.assertDatabaseCount('users', 0);
		expect((await create()).get('id')).toBe(1);
	});

	test('mail, jobs, events and files are recorded', async () => {
		const container = app.app.context.container;

		await app.run(async () => {
			await container
				.resolve(MAIL_TOKEN)
				.send({ to: 'a@example.test', subject: 'Hi', body: 'Hello' });
			await container.resolve(QUEUE_TOKEN).dispatch(new Greet(), { name: 'run' });
			app.queue.fake();
			await container.resolve(QUEUE_TOKEN).dispatch(new Greet(), { name: 'held' });
			const bus = container.resolve(EVENTS_TOKEN);

			await bus.dispatch('harness.said', 'once');
			app.events.fake();
			await bus.dispatch('harness.said', 'twice');
			await container.resolve(STORAGE_TOKEN).put('reports/a.txt', 'a');
		});

		app.mail.assertSent((message) => message.to === 'a@example.test');
		app.mail.assertSentTimes((message) => message.subject === 'Hi', 1);
		app.queue.assertPushed(Greet, { name: 'held' });
		app.queue.assertPushedTimes(Greet, 2);
		app.queue.assertNotPushed(Idle);
		app.events.assertDispatched('harness.said', 'twice');
		app.events.assertDispatchedTimes('harness.said', 2);
		expect(handled.splice(0).sort()).toEqual(['event once', 'run']);
		await app.storage.assertExists('reports/a.txt');
		await app.storage.assertMissing('reports/b.txt');
		await expect(app.storage.assertExists('reports/b.txt')).rejects.toThrow('stored: ');
		await expect(app.storage.assertMissing('reports/a.txt')).rejects.toThrow('Expected no file');
		expect(() => app.storage.assertNothingStored()).toThrow('Expected no files');
	});

	test('records are emptied between tests', async () => {
		app.mail.assertNothingSent();
		app.queue.assertNothingPushed();
		app.events.assertNothingDispatched();
		app.storage.assertNothingStored();
		app.http.assertNothingSent();
		await expect(app.storage.assertMissing('x', { workspace: 1 })).resolves.toBeUndefined();
	});

	test('outbound requests are answered by fakes, also through safeFetch', async () => {
		app.http.fake('https://weather.invalid/*', { status: 200, json: { degrees: 4 } });

		expect(await (await fetch('https://weather.invalid/oslo')).json()).toEqual({ degrees: 4 });
		expect((await safeFetch('https://weather.invalid/rome')).status).toBe(200);
		app.http.assertSent('https://weather.invalid/*');
	});

	test('the schedule, the outbox and the clock are under the control of the test', async () => {
		app.travelTo(new Date(2030, 0, 1, 10, 16));
		expect(new Date().getFullYear()).toBe(2030);
		expect(await app.schedule.run()).toBe(0);
		expect(await app.schedule.run(new Date(2030, 0, 1, 10, 17))).toBe(1);
		expect(ran).toEqual(['hourly']);
		app.travelBack();
		expect(new Date().getFullYear()).not.toBe(2030);
		expect(await app.outbox.drain()).toEqual({ processed: 0, reachedLimit: false });
		await app.run((db) => app.app.outbox.publish(db, 'harness.stored', {}));
		expect(await app.outbox.drain({ maxDeliveries: 1 })).toEqual({
			processed: 1,
			reachedLimit: true,
		});
		expect(handled).toContain('stored');
	});

	test('a server error says what was thrown and where', async () => {
		const response = await app.get('/api/v1/boom');

		expect(() => response.assertOk()).toThrow(/server: Error: the wiring is loose\n {4}at /);
		expect(app.environment.APP_ENV).toBe('test');
		await app.app.context.container.resolve(CACHE_TOKEN).put('kept', 1, 1000);
		app.travelTo(new Date(2040, 0, 1));
	});

	test('the cache and the clock of the test before are gone', async () => {
		const cache = app.app.context.container.resolve(CACHE_TOKEN);

		expect(await cache.get('kept')).toBeUndefined();
		expect(new Date().getFullYear()).not.toBe(2040);
	});

	test('the throttles of the definition limit its own route and the API quota', async () => {
		for (const expected of [200, 200, 429]) {
			expect((await app.get('/api/v1/ping')).status).toBe(expected);
		}

		(await app.get('/api/v1/auth/me', { headers: { 'x-exhausted': '1' } })).assertStatus(429);
	});

	test('a test is not throttled, however many requests it sends', async () => {
		for (let sent = 0; sent < 130; sent++) {
			(await app.get('/api/v1/auth/me')).assertUnauthorized();
		}

		expect(resolveLoginRateLimit(app.environment).maxAttempts).toBeGreaterThan(1_000_000);
		expect(resolveRegisterRateLimit(app.environment).maxAttempts).toBeGreaterThan(1_000_000);
	});
});

describe('an application without tenancy', () => {
	const database = testDatabase(false);

	beforeAll(database.create);

	const app = useApplication({
		app: definition(false),
		root: database.root,
		environment: database.environment,
	});

	afterAll(database.drop);

	accountsByEmail(app, Plain, false);

	// Read while the file is collected, before anything has booted.
	expect(() => app.environment).toThrow('inside tests and their hooks');

	recordsAcrossTransactions(app);

	// The client runs the response steps of the application's server, also where no route answers.
	test('the test client serves public files and unknown paths as the server does', async () => {
		await mkdir(join(database.root, 'public'), { recursive: true });
		await writeFile(join(database.root, 'public', 'robots.txt'), 'User-agent: *');

		const file = await app.get('/robots.txt');

		expect(file.status).toBe(200);
		expect(file.text).toBe('User-agent: *');

		const missing = await app.get('/nowhere');

		expect(missing.status).toBe(404);
		expect(missing.headers.get('x-request-id')).toBeTruthy();
		expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
	});

	test('an account without a membership needs workspaces', async () => {
		await expect(app.user({ role: null })).rejects.toThrow('its accounts have no membership');
	});

	test('a session cookie and an API token each pass only their own guard', async () => {
		const user = await app.user();

		const handle = inProcess({
			routes: app.app.routes,
			env: app.environment,
		});

		const origin = new URL(app.environment.APP_URL ?? 'http://test.local').origin;

		const send = (path: string, headers: Record<string, string>, body?: object) =>
			handle(
				new Request(`${origin}${path}`, {
					method: body ? 'POST' : 'GET',
					headers: {
						host: new URL(origin).host,
						accept: 'application/json',
						...(body ? { 'content-type': 'application/json' } : {}),
						...headers,
					},
					...(body ? { body: JSON.stringify(body) } : {}),
				}),
			);

		const pairs = (response: Response) =>
			response.headers.getSetCookie().map((value) => value.split(';')[0] ?? '');

		const csrfOf = (jar: readonly string[]) =>
			decodeURIComponent(/csrf=([^;]+)/.exec(jar.join('; '))?.[1] ?? '');

		const first = pairs(await send('/api/v1/auth/csrf', {}));

		const browser = { origin, cookie: first.join('; '), 'x-csrf-token': csrfOf(first) };

		const credentials = { email: user.email, password: user.password };

		const signedIn = await send('/api/v1/auth/login', browser, credentials);

		const issued = await send('/api/v1/auth/tokens', browser, { ...credentials, name: 'guards' });

		expect([signedIn.status, issued.status]).toEqual([200, 200]);

		const jar = pairs(signedIn);

		const session = jar.find((pair) => !pair.includes('csrf=')) ?? '';

		const [sessionName = '', sessionValue = ''] = session.split('=');

		const { token } = (await issued.json()) as { token: string };

		expect([sessionValue.length > 0, token.length > 0]).toEqual([true, true]);

		const read = async (headers: Record<string, string>) =>
			(await send('/api/v1/auth/me', headers)).status;

		expect(await read({ cookie: jar.join('; ') })).toBe(200);
		expect(await read({ authorization: `Bearer ${token}` })).toBe(200);
		expect(await read({ authorization: `Bearer ${sessionValue}` })).toBe(401);
		expect(await read({ authorization: `Bearer ${decodeURIComponent(sessionValue)}` })).toBe(401);
		expect(await read({ cookie: `${sessionName}=${token}` })).toBe(401);

		const write = async (headers: Record<string, string>) =>
			(await send('/api/v1/auth/logout', headers, {})).status;

		const cookie = jar.join('; ');

		// A request that a cookie signs in is checked for CSRF; one that a token signs in is not.
		expect(await write({ origin, cookie })).toBe(403);
		// A header that is no token does not let the cookie in unchecked.
		expect([401, 403]).toContain(await write({ origin, cookie, authorization: 'Bearer nonsense' }));
		expect(await write({ authorization: `Bearer ${token}` })).toBe(200);
		expect(await write({ origin, cookie, 'x-csrf-token': csrfOf(jar) })).toBe(200);
	});

	test('an administrator is the administrator of the application', async () => {
		const admin = await app.user({ role: 'admin' });

		expect(admin.workspaceId).toBeUndefined();
		(await app.actingAs(admin).get('/api/v1/auth/me'))
			.assertOk()
			.assertJson({ platformRole: 'admin' });
		(await app.actingAs(admin, { abilities: [] }).get('/api/v1/auth/me')).assertOk();
		await app.run(() => Project.create({ name: 'Roof', note: null }));
		await app.assertDatabaseCount('projects', 1);
		await app.storage.assertMissing('nothing');
	});

	test('a console left open on the test database is closed, or else named', async () => {
		const environment = {
			...process.env,
			...database.environment,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
		};

		const template = new URL(database.environment.TEST_MIGRATION_DATABASE_URL);

		const superuser = new URL(database.server);

		superuser.pathname = template.pathname;

		for (const url of [template.href, superuser.href]) {
			const open = new SQL({ ...postgresUrlOptions(url), max: 1 });

			try {
				await open.unsafe('SELECT 1');
				const prepared = prepareTestDatabase(definition(false), environment, database.root);

				if (url === template.href) {
					await (await prepared).release();
				} else {
					// The migration role may not end a superuser's session.
					await expect(prepared).rejects.toThrow('Close the connections to');
				}
			} finally {
				await open.close().catch(() => {});
			}
		}
	});

	test('workspaces and owners need tenancy', async () => {
		await expect(app.user({ workspace: 2 })).rejects.toThrow('no tenancy');
		await expect(app.workspace()).rejects.toThrow('no tenancy');
		await expect(app.run(() => 1, { workspace: 1 })).rejects.toThrow('no tenancy');
		await expect(app.user({ role: 'owner' })).rejects.toThrow('workspace owners');
		await expect(app.visiting('acme').get('/api/v1/ping')).rejects.toThrow(
			'app.visiting() needs tenants.subdomains.',
		);
	});

	test('account mail links to the APP_URL host', async () => {
		const user = await app.user();

		(await app.post('/api/v1/auth/forgot-password', { email: user.email })).assertOk();
		app.mail.assertSent((message) => message.body.includes('http://test.local/'));
	});
});

describe('rows that migrations insert', () => {
	const database = testDatabase(false);

	beforeAll(async () => {
		await database.create();
		await writeFile(
			join(database.root, 'src/db/migrations/0004_reference.ts'),
			`import { defineMigration } from ${JSON.stringify(resolve(import.meta.dir, '../../src/core/database/migrations/runner.ts'))};
export default defineMigration({
	name: '0004_reference',
	async up(schema, db) {
		for (const statement of [
			\`CREATE TABLE kinds (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, big bigint, exact numeric,
				nothing jsonb, bytes bytea, at timestamptz, tags text[],
				doubled numeric GENERATED ALWAYS AS (big * 2) STORED)\`,
			\`INSERT INTO kinds (big, exact, nothing, bytes, at, tags)
				VALUES (9007199254740993, 0.1234567890123456789, 'null', '\\\\x00ff', 'infinity', '{a,NULL}')\`,
			'CREATE TABLE heads (id int PRIMARY KEY, member_id int)',
			'CREATE TABLE members (id int PRIMARY KEY, head_id int REFERENCES heads)',
			'ALTER TABLE heads ADD FOREIGN KEY (member_id) REFERENCES members',
			'INSERT INTO heads VALUES (1, NULL)',
			'INSERT INTO members VALUES (1, 1)',
			'UPDATE heads SET member_id = 1',
			'CREATE MATERIALIZED VIEW totals AS SELECT count(*)::int AS kinds FROM kinds',
			'CREATE MATERIALIZED VIEW doubled_totals AS SELECT kinds * 2 AS twice FROM totals',
			'CREATE MATERIALIZED VIEW later AS SELECT 1 AS one WITH NO DATA',
			// Rows of a table and of one that inherits from it.
			'CREATE TABLE parents (id int)',
			'CREATE TABLE kids () INHERITS (parents)',
			'INSERT INTO parents VALUES (1)',
			'INSERT INTO kids VALUES (2)',
			// A trigger that must not run again for restored rows, and a key checked at commit.
			'CREATE TABLE seen (kind int)',
			"CREATE FUNCTION note_kind() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN INSERT INTO seen VALUES (NEW.id); RETURN NEW; END'",
			'CREATE TRIGGER noted AFTER INSERT ON kinds FOR EACH ROW EXECUTE FUNCTION note_kind()',
			'CREATE TABLE children (kind_id int REFERENCES kinds DEFERRABLE INITIALLY DEFERRED)',
			'INSERT INTO children VALUES (1)',
			'GRANT ALL ON parents, kids, seen, children TO ${new URL(database.environment.TEST_DATABASE_URL).username}',
			'GRANT ALL ON kinds, heads, members TO ${new URL(database.environment.TEST_DATABASE_URL).username}',
			'GRANT SELECT ON totals, doubled_totals TO ${new URL(database.environment.TEST_DATABASE_URL).username}',
		]) {
			await db.unsafe(statement);
		}
	},
	down() {},
});`,
		);
	});

	const app = useApplication({
		app: definition(false),
		root: database.root,
		environment: database.environment,
	});

	afterAll(database.drop);

	const execute = (text: string) => app.run((db) => db.execute({ text, params: [] }));

	// An afterEach of a test file still has the application.
	afterEach(async () => void (await execute('SELECT 1')));

	const held = () =>
		execute(
			`SELECT id, big::text, exact::text, nothing::text, encode(bytes, 'hex') AS bytes, at::text,
				tags::text, doubled::text FROM kinds`,
		);

	const migrated = {
		id: 1,
		big: '9007199254740993',
		exact: '0.1234567890123456789',
		nothing: 'null',
		bytes: '00ff',
		at: 'infinity',
		tags: '{a,NULL}',
		doubled: '18014398509481986',
	};

	for (const run of ['first', 'second']) {
		test(`are as they were before the ${run} test`, async () => {
			expect(await held()).toEqual([migrated]);
			await app.assertDatabaseHas('heads', { id: 1, member_id: 1 });
			await app.assertDatabaseHas('members', { id: 1, head_id: 1 });
			await app.assertDatabaseHas('totals', { kinds: 1 });
			await app.assertDatabaseHas('doubled_totals', { twice: 2 });
			await app.assertDatabaseCount('parents', 2);
			await app.assertDatabaseCount('kids', 1);
			await app.assertDatabaseCount('seen', 0);
			await app.assertDatabaseCount('children', 1);
			await execute(`INSERT INTO kinds (big) VALUES (1)`);

			// Only its owner may refresh it: the reset has to bring the rows back.
			const owner = new SQL(postgresUrlOptions(app.environment.TEST_MIGRATION_DATABASE_URL ?? ''));

			try {
				await owner.unsafe('REFRESH MATERIALIZED VIEW totals');
			} finally {
				await owner.close();
			}

			await app.assertDatabaseHas('totals', { kinds: 2 });
			await execute('UPDATE heads SET member_id = NULL');
			await execute('DELETE FROM members');
		});
	}
});

describe('a migration whose file is gone empties the database and leaves it as it was set up', () => {
	const database = testDatabase(false);

	const { username: owner } = new URL(database.environment.TEST_MIGRATION_DATABASE_URL);

	const { username: runtime } = new URL(database.environment.TEST_DATABASE_URL);

	const template = new URL(database.environment.TEST_MIGRATION_DATABASE_URL).pathname.slice(1);

	const asSuperuser = async <T>(statements: readonly string[]) => {
		const url = new URL(database.server);

		url.pathname = `/${template}`;

		const admin = new SQL({ ...postgresUrlOptions(url.href), max: 1 });

		try {
			const results: T[] = [];

			for (const statement of statements) {
				results.push(...(await admin.unsafe<T[]>(statement)));
			}

			return results;
		} finally {
			await admin.close();
		}
	};

	/** What belongs to the database rather than to its migrations. */
	const kept = () =>
		asSuperuser([
			`SELECT d.oid::text, pg_get_userbyid(datdba) AS owner, datacl::text AS grants,
				(SELECT setconfig::text FROM pg_db_role_setting WHERE setdatabase = d.oid AND setrole = 0) AS settings
			FROM pg_database d WHERE datname = current_database()`,
			`SELECT oid::text, nspacl::text AS grants FROM pg_namespace WHERE nspname = 'public'`,
			`SELECT defaclrole::regrole::text AS role, defaclobjtype::text AS kind, defaclacl::text AS grants
			FROM pg_default_acl ORDER BY 1, 2`,
			'SELECT extname FROM pg_extension ORDER BY 1',
		]);

	beforeAll(database.create);

	afterAll(database.drop);

	test('for a migration role that could not create it anew', async () => {
		const file = join(database.root, 'src/db/migrations/0004_objects.ts');

		await writeFile(
			file,
			`import { defineMigration } from ${JSON.stringify(resolve(import.meta.dir, '../../src/core/database/migrations/runner.ts'))};
export default defineMigration({
	name: '0004_objects',
	async up(schema, db) {
		for (const statement of [
			'CREATE SCHEMA reporting',
			'CREATE SCHEMA billing',
			'CREATE TABLE billing.invoices (id int)',
			"CREATE TYPE mood AS ENUM ('calm')",
			'CREATE DOMAIN positive AS int CHECK (VALUE > 0)',
			'CREATE TYPE pair AS (first mood, second positive)',
			'CREATE TYPE span AS RANGE (subtype = int4)',
			'CREATE COLLATION plain (locale = "C")',
			'CREATE SEQUENCE numbers',
			"CREATE FUNCTION doubled(positive) RETURNS int LANGUAGE sql AS 'SELECT $1 * 2'",
			"CREATE PROCEDURE idle() LANGUAGE sql AS ''",
			'CREATE AGGREGATE total(int) (sfunc = int4pl, stype = int)',
			'CREATE TABLE counted (id int GENERATED ALWAYS AS IDENTITY, feeling mood, slot span)',
			'CREATE VIEW counts AS SELECT count(*) FROM counted',
			'CREATE MATERIALIZED VIEW kept_counts AS SELECT * FROM counts',
			'CREATE TABLE parted (id int) PARTITION BY RANGE (id)',
			'CREATE TABLE low PARTITION OF parted FOR VALUES FROM (0) TO (10)',
		]) {
			await db.unsafe(statement);
		}
	},
	down() {},
});`,
		);

		const settings = {
			...process.env,
			...database.environment,
			CACHE_DRIVER: 'array',
			QUEUE_DRIVER: 'sync',
		};

		const prepare = () => prepareTestDatabase(definition(false), settings, database.root);

		await (await prepare()).release();
		await asSuperuser([
			'CREATE EXTENSION pg_trgm',
			`GRANT USAGE ON SCHEMA public TO ${runtime} WITH GRANT OPTION`,
			// By another role than the migrations', which only it could grant again.
			`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${runtime}`,
			`ALTER DATABASE ${template} SET statement_timeout = '7s'`,
			`REVOKE TEMPORARY ON DATABASE ${template} FROM PUBLIC`,
			'INSERT INTO billing.invoices VALUES (1)',
			// Another role's schema, and an extension it installed into one of the migrations'.
			'CREATE SCHEMA theirs',
			'CREATE TABLE theirs.secret (id serial)',
			`CREATE SCHEMA tools AUTHORIZATION ${owner}`,
			'CREATE EXTENSION citext SCHEMA tools',
			`ALTER ROLE ${owner} NOCREATEDB`,
		]);

		const before = await kept();

		// Renamed: the record of `0004_objects` has no file any more.
		const renamed = join(database.root, 'src/db/migrations/0005_objects.ts');

		await writeFile(
			renamed,
			(await readFile(file, 'utf8'))
				.replace('0004_objects', '0005_objects')
				.replace("'CREATE SCHEMA reporting',", ''),
		);
		await rm(file);
		// A console left in a transaction, whose locks the reset would wait for.
		const open = new SQL({
			...postgresUrlOptions(database.environment.TEST_MIGRATION_DATABASE_URL),
			max: 1,
		});

		try {
			await open.unsafe('BEGIN');
			await open.unsafe('SELECT * FROM billing.invoices');
			// Migrated first; only the copy needs CREATEDB.
			await expect(prepare()).rejects.toThrow('needs CREATEDB');
		} finally {
			await open.close().catch(() => {});
		}
		expect(await kept()).toEqual(before);
		expect(
			await asSuperuser([
				// What only the gone migration made is gone; what others made is not.
				"SELECT nspname FROM pg_namespace WHERE nspname IN ('reporting', 'theirs', 'tools') ORDER BY 1",
			]),
		).toEqual([{ nspname: 'theirs' }, { nspname: 'tools' }]);
		expect(await asSuperuser(['SELECT id FROM billing.invoices'])).toEqual([]);
		expect(
			await asSuperuser(["SELECT name FROM framework_migrations WHERE name = '0005_objects'"]),
		).toHaveLength(1);
		// A table in a schema the login may not use is none of a copy's concern.
		await asSuperuser([`ALTER ROLE ${owner} CREATEDB`]);
		await (await prepare()).release();
	});
});

describe('a wrong setup says what to fix, in one sentence', () => {
	const database = testDatabase(false);

	const template = () =>
		new URL(database.environment.TEST_MIGRATION_DATABASE_URL).pathname.slice(1);

	const settings = (changes: Record<string, string> = {}) => ({
		...process.env,
		...database.environment,
		CACHE_DRIVER: 'array',
		QUEUE_DRIVER: 'sync',
		...changes,
	});

	const changed = (name: keyof typeof database.environment, change: (url: URL) => void) => {
		const url = new URL(database.environment[name]);

		change(url);

		return { [name]: url.href };
	};

	const prepare = (changes?: Record<string, string>) =>
		prepareTestDatabase(definition(false), settings(changes), database.root);

	const administer = async (statement: string, name = '') => {
		const url = new URL(database.server);

		url.pathname = name ? `/${name}` : url.pathname;

		const admin = new SQL(postgresUrlOptions(url.href));

		try {
			await admin.unsafe(statement);
		} finally {
			await admin.close();
		}
	};

	beforeAll(database.create);

	afterAll(database.drop);

	test('settings, names and connections', async () => {
		await expect(prepare({ TEST_DATABASE_URL: '' })).rejects.toThrow('Set TEST_DATABASE_URL to');

		const named = (name: string) => ({
			...changed('TEST_DATABASE_URL', (url) => {
				url.pathname = `/${name}`;
			}),
			...changed('TEST_MIGRATION_DATABASE_URL', (url) => {
				url.pathname = `/${name}`;
			}),
		});

		await expect(prepare(named('shop_prod'))).rejects.toThrow('its name must contain "test"');
		await expect(prepare(named(`shop_test_${'x'.repeat(50)}`))).rejects.toThrow('is too long');
		await expect(prepare(named(`shop_test_${'é'.repeat(26)}`))).rejects.toThrow('is too long');
		await expect(
			prepare(
				changed('TEST_MIGRATION_DATABASE_URL', (url) => {
					url.password = 'wrong';
				}),
			),
		).rejects.toThrow('refused the password of role');
		await expect(
			prepare({
				...changed('TEST_DATABASE_URL', (url) => {
					url.port = '1';
				}),
				...changed('TEST_MIGRATION_DATABASE_URL', (url) => {
					url.port = '1';
				}),
			}),
		).rejects.toThrow('which did not accept a connection');
	});

	test('a migration role that may not copy the database, and a login that is full', async () => {
		const role = new URL(database.environment.TEST_MIGRATION_DATABASE_URL).username;

		const runtime = new URL(database.environment.TEST_DATABASE_URL).username;

		await administer(`ALTER ROLE ${role} NOCREATEDB`);
		await expect(prepare()).rejects.toThrow('needs CREATEDB');
		await administer(`ALTER ROLE ${role} CREATEDB`);
		// Migrated first: the next start only copies the database.
		await (await prepare()).release();
		await administer(`ALTER DATABASE ${template()} OWNER TO CURRENT_USER`);
		// The role keeps the schema of the database it no longer owns, but may not copy it.
		await administer(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`, template());
		await expect(prepare()).rejects.toThrow('may not copy');
		await administer(`ALTER DATABASE ${template()} OWNER TO ${role}`);
		await administer(`ALTER ROLE ${runtime} CONNECTION LIMIT 0`);
		await expect(prepare()).rejects.toThrow('PostgreSQL refused TEST_DATABASE_URL');
		await administer(`ALTER ROLE ${runtime} CONNECTION LIMIT -1`);
	});

	test('the application, its boot and its stop', async () => {
		const options = {
			environment: { ...database.environment, CACHE_DRIVER: 'array' },
			root: database.root,
		};

		await expect(
			applicationForFile({
				...options,
				app: definition(false),
				environment: { APP_ENV: 'production' },
			}),
		).rejects.toThrow('refuses a production environment');

		const directory = process.cwd();

		process.chdir(tmpdir());
		try {
			await expect(applicationForFile({})).rejects.toThrow('No src/app.ts above');
		} finally {
			process.chdir(directory);
		}

		const refused = resourceService(createServiceToken<string>('harness.refused'), {
			create: () => ({
				name: 'harness.refused',
				open: async () => {
					throw new Error('the printer is on fire');
				},
				close: () => {},
			}),
		});

		const stuck = resourceService(createServiceToken<string>('harness.stuck'), {
			create: () => ({
				name: 'harness.stuck',
				open: async () => ({ ok: true as const, value: 'opened' }),
				close: () => {
					throw new Error('the drawer is stuck');
				},
			}),
		});

		const providing = (provider: ServiceDeclaration) => {
			const base = definition(false);

			return defineApplication({ ...base, register: { ...base.register, providers: [provider] } });
		};

		await expect(applicationForFile({ ...options, app: providing(refused) })).rejects.toThrow();
		await expect(
			(await applicationForFile({ ...options, app: providing(stuck) })).stop(),
		).rejects.toThrow('did not stop cleanly');

		const greeting = createServiceToken<string>('harness.greeting');

		const replaced = await applicationForFile({
			...options,
			app: providing(valueService(greeting, 'declared')),
			services: [valueService(greeting, 'replaced')],
		});

		expect(replaced.booted.context.container.resolve(greeting)).toBe('replaced');
		await replaced.stop();

		// Nothing leaves the test while the application boots, even where it catches the refusal.
		const calling = resourceService(createServiceToken<string>('harness.calling'), {
			create: () => ({
				name: 'harness.calling',
				open: async () => {
					await fetch('https://nowhere.invalid/boot').catch(() => {});

					return { ok: true as const, value: 'opened' };
				},
				close: () => {},
			}),
		});

		const real = globalThis.fetch;

		await expect(applicationForFile({ ...options, app: providing(calling) })).rejects.toThrow(
			'Unexpected outbound request GET https://nowhere.invalid/boot',
		);
		expect(globalThis.fetch).toBe(real);

		// A directory the framework does not read is warned about.
		await mkdir(join(database.root, 'src/model'), { recursive: true });

		const prepared = await prepareTestDatabase(definition(false), settings(), database.root);

		const lines: string[] = [];

		try {
			const composed = await buildApplication(definition(false), {
				root: database.root,
				environment: prepared.environment,
			});

			const booted = await composed.boot({
				environment: prepared.environment,
				testing: { log: { write: (line: string) => void lines.push(line) } },
			});

			expect(lines.join('')).toContain('src/model is not read');
			expect(() => booted.context.container.resolve(createServiceToken('harness.absent'))).toThrow(
				'harness.absent',
			);
			await booted.application.stop();
		} finally {
			await prepared.release();
		}

		// A boot that fails after its services started stops them.
		let closed = 0;

		const open = resourceService(createServiceToken<string>('harness.open'), {
			create: () => ({
				name: 'harness.open',
				open: async () => ({ ok: true as const, value: 'opened' }),
				close: () => void closed++,
			}),
		});

		const base = definition(false);

		const failing = service(createServiceToken<string>('harness.failing'), {
			dependencies: [open.token],
			create: () => {
				throw new Error('no services');
			},
		});

		await expect(
			applicationForFile({
				...options,
				app: defineApplication({
					...base,
					register: { ...base.register, providers: [open, failing] },
				}),
			}),
		).rejects.toThrow('no services');
		expect(closed).toBe(1);

		// Without `app`, the definition of the root's src/app.ts is booted.
		Reflect.set(globalThis, 'harnessDefinition', definition(false));
		await writeFile(
			join(database.root, 'src/app.ts'),
			'export default Reflect.get(globalThis, "harnessDefinition");\n',
		);
		await (await applicationForFile(options)).stop();
	});

	test('a file in src/observers observes its model', async () => {
		const directory = join(database.root, 'src/observers');

		const framework = JSON.stringify(resolve(import.meta.dir, '../../src/bootstrap/listeners.ts'));

		const project = JSON.stringify(resolve(import.meta.dir, '../helpers/harnessProject.ts'));

		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, 'ProjectObserver.ts'),
			`import { defineObserver } from ${framework};
import { observed, Project } from ${project};
export default defineObserver(Project, {
	created: (record) => void observed.push(record.get('name')),
});`,
		);

		try {
			const started = await applicationForFile({
				app: definition(false),
				root: database.root,
				environment: database.environment,
			});

			try {
				await started.accounts.run(() => Project.create({ name: 'Roof', note: null }));
				expect(observed).toEqual(['Roof']);
			} finally {
				await started.stop();
			}
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test('an application without accounts has no users to create or sign in', async () => {
		const bare = defineApplication({ name: 'bare' });

		const started = await applicationForFile({
			app: bare,
			root: database.root,
			// Without a secret there is no CSRF cookie to issue.
			environment: { ...database.environment, SESSION_SECRET: '', CSRF_SECRET: '' },
		});

		try {
			await expect(started.accounts.user()).rejects.toThrow('has no auth, so it has no users');
			await expect(started.accounts.credential({ id: 1 }, {}, 'http://test.local')).rejects.toThrow(
				'nobody can sign in',
			);
		} finally {
			await started.stop();
		}
	});

	const query = async <T>(text: string, database_ = 'postgres') => {
		const url = new URL(database.server);

		url.pathname = `/${database_}`;

		const admin = new SQL(postgresUrlOptions(url.href));

		try {
			return await admin.unsafe<T[]>(text);
		} finally {
			await admin.close();
		}
	};

	const cloneOf = (environment: Readonly<Record<string, string | undefined>>) =>
		new URL(environment.TEST_DATABASE_URL ?? '').pathname.slice(1);

	test('a database the tests did not create is never dropped', async () => {
		const taken = `${template()}_w0`;

		await query(`CREATE DATABASE ${taken}`);

		try {
			const prepared = await prepare();

			expect(cloneOf(prepared.environment)).toBe(`${template()}_w1`);

			// A run that is killed leaves its copy, which the next one replaces.
			const [copy] = await query<{ limit: number }>(
				`SELECT datconnlimit AS limit FROM pg_database WHERE datname = '${template()}_w1'`,
			);

			await prepared.release();
			const migrator = new URL(database.environment.TEST_MIGRATION_DATABASE_URL).username;

			await query(
				`CREATE DATABASE ${template()}_w1 OWNER ${migrator} CONNECTION LIMIT ${copy?.limit}`,
			);

			const next = await prepare();

			expect(cloneOf(next.environment)).toBe(`${template()}_w1`);
			await next.release();

			// What an interrupted drop leaves behind.
			await query(`CREATE DATABASE ${template()}_w1 OWNER ${migrator}`);
			await query(`UPDATE pg_database SET datconnlimit = -2 WHERE datname = '${template()}_w1'`);

			const after = await prepare();

			expect(cloneOf(after.environment)).toBe(`${template()}_w1`);
			await after.release();
			expect(await query(`SELECT 1 FROM pg_database WHERE datname = '${taken}'`)).toHaveLength(1);
		} finally {
			await query(`DROP DATABASE ${taken} WITH (FORCE)`);
		}
	});

	test('one file at a time copies the database, and the copy has its grants', async () => {
		await query(`REVOKE TEMPORARY ON DATABASE ${template()} FROM PUBLIC`);
		const holder = new SQL({
			...postgresUrlOptions(new URL('/postgres', database.server).href),
			max: 1,
		});

		try {
			const [held] = await holder.unsafe(
				`SELECT pg_backend_pid() AS pid, pg_advisory_lock(hashtext('strata.test:${template()}'))`,
			);

			const prepared = prepare();

			for (;;) {
				const [waiting] = await query(
					`SELECT 1 FROM pg_stat_activity WHERE ${held.pid} = ANY(pg_blocking_pids(pid))`,
				);

				if (waiting) {
					break;
				}

				await Bun.sleep(20);
			}

			expect(
				await query(`SELECT 1 FROM pg_database WHERE datname LIKE '${template()}\\_w%'`),
			).toHaveLength(0);
			await holder.unsafe('SELECT pg_advisory_unlock_all()');
			const copied = await prepared;

			const runtime = new URL(database.environment.TEST_DATABASE_URL).username;

			expect<unknown[]>(
				await query(
					`SELECT has_database_privilege('${runtime}', '${cloneOf(copied.environment)}', 'TEMPORARY') AS granted`,
				),
			).toEqual([{ granted: false }]);
			await copied.release();
		} finally {
			await holder.close();
		}
	});

	test('a reset names the transaction a test left open instead of waiting for it', async () => {
		const prepared = await prepare();

		const open = new SQL({
			...postgresUrlOptions(prepared.environment.TEST_DATABASE_URL ?? ''),
			max: 1,
		});

		try {
			await open.unsafe('BEGIN');
			await open.unsafe(`INSERT INTO projects (name) VALUES ('held')`);
			await expect(prepared.reset()).rejects.toThrow(
				"left a transaction open in the test database: await every query, and commit or roll back what you begin. Its last statement: INSERT INTO projects (name) VALUES ('held')",
			);
			await prepared.reset();
			// Any other failure of a reset speaks for itself.
			const url = new URL(database.environment.TEST_MIGRATION_DATABASE_URL);

			url.pathname = `/${cloneOf(prepared.environment)}`;
			const owner = new SQL(postgresUrlOptions(url.href));

			try {
				await owner.unsafe('DROP TABLE projects');
			} finally {
				await owner.close();
			}

			await expect(prepared.reset()).rejects.toThrow('does not exist');
		} finally {
			await open.close().catch(() => {});
			await prepared.release();
		}
	});

	test('the jobs and values a test left in Redis are deleted', async () => {
		const started = await applicationForFile({
			app: definition(false),
			root: database.root,
			redis: true,
			environment: {
				...database.environment,
				CACHE_DRIVER: 'redis',
				QUEUE_DRIVER: 'redis',
				REDIS_URL: '',
				TEST_REDIS_URL: process.env.REDIS_URL,
			},
		});

		const redis = new RedisClient(process.env.REDIS_URL);

		const keys = async (): Promise<string[]> =>
			redis.send('KEYS', [`*${started.environment.APP_KEY_PREFIX}*`]);

		try {
			const { container } = started.booted.context;

			const dispatch = async () => {
				await container.resolve(QUEUE_TOKEN).dispatch(new Greet(), { name: 'later' });
				await container.resolve(CACHE_TOKEN).put('kept', 1, 60);
				expect(await keys()).not.toHaveLength(0);
			};

			await dispatch();
			await started.reset();
			expect(await keys()).toHaveLength(0);
			await dispatch();
		} finally {
			await started.stop();
		}

		try {
			expect(await keys()).toHaveLength(0);
		} finally {
			redis.close();
		}
	});

	test('a stray request, data made too early and concurrent tests fail with the reason', async () => {
		const file = join(database.root, 'misused.test.ts');

		const source = (path: string) => JSON.stringify(resolve(import.meta.dir, '../../src', path));

		await writeFile(
			file,
			`import { beforeAll, test } from 'bun:test';
import { defineApplication } from ${source('bootstrap/application/definition.ts')};
import { useApplication } from ${source('bootstrap/testing.ts')};

const app = useApplication({
	app: defineApplication({ name: 'bare' }),
	root: import.meta.dir,
	environment: ${JSON.stringify(database.environment)},
});

if (process.env.TOO_EARLY) {
	beforeAll(() => app.run(() => 1));
}

for (const name of ['first', 'second']) {
	test(name, async () => {
		await Bun.sleep(100);
		await fetch('https://nowhere.invalid/' + name).catch(() => {});
	});
}`,
		);

		const run = async (flags: readonly string[], env: Record<string, string> = {}) => {
			const child = Bun.spawn([process.execPath, 'test', ...flags, file], {
				cwd: database.root,
				env: { ...process.env, ...env },
				stdout: 'pipe',
				stderr: 'pipe',
			});

			const output = await new Response(child.stderr).text();

			expect(await child.exited).not.toBe(0);

			return output;
		};

		expect(await run([])).toContain('https://nowhere.invalid/second');
		expect(await run([], { TOO_EARLY: '1' })).toContain(
			'create data in the test, in beforeEach or in afterEach',
		);
		expect(await run(['--concurrent'])).toContain('inside a concurrent test');
	});

	test('the fetch of a test file is restored after it', () => {
		expect(Reflect.get(globalThis.fetch, Symbol.for('@getstrata/fakeFetch'))).toBeUndefined();
	});

	test('no exporter of the process environment hears of a test', async () => {
		const posted: string[] = [];

		const collector = Bun.serve({
			port: 0,
			fetch: (request) => {
				posted.push(new URL(request.url).pathname);

				return new Response('{}');
			},
		});

		const names = [
			'OTEL_EXPORTER_OTLP_ENDPOINT',
			'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
			'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
			'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
			'SIEM_EXPORT_URL',
		];

		const original = names.map((name) => [name, process.env[name]] as const);

		try {
			for (const name of names) {
				process.env[name] = `http://127.0.0.1:${collector.port}`;
			}

			const started = await applicationForFile({
				app: definition(false),
				root: database.root,
				environment: { ...database.environment, OTEL_SDK_DISABLED: 'false' },
			});

			try {
				expect(names.filter((name) => started.environment[name])).toEqual([]);
				await started.host.dispatch(new Request('http://test.local/api/v1/nothing'));
			} finally {
				await started.stop();
			}

			expect(posted).toEqual([]);
		} finally {
			for (const [name, value] of original) {
				if (value === undefined) {
					delete process.env[name];
				} else {
					process.env[name] = value;
				}
			}

			await collector.stop(true);
		}
	});

	test('a superuser resets without TRUNCATE', async () => {
		const superuser = new URL(database.server);

		superuser.pathname = `/${template()}`;
		const prepared = await prepare({ TEST_MIGRATION_DATABASE_URL: superuser.href });

		try {
			await prepared.reset();
		} finally {
			await prepared.release();
		}
	});

	test('errors of the log are shown with their frames', () => {
		const line = (record: object) => errorLine(JSON.stringify(record));

		expect(line({ level: 'info', message: 'fine' })).toBeUndefined();
		expect(line({ level: 'error', message: 'broke' })).toBe('broke');
		expect(
			line({
				level: 'error',
				error: {
					name: 'Error',
					message: 'broke',
					stack: 'Error: broke\n    at mine (src/a.ts:1:1)\n    at theirs (node_modules/b.js:1:1)',
				},
			}),
		).toBe('Error: broke\n    at mine (src/a.ts:1:1)');
	});
});
