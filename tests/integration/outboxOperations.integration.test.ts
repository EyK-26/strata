import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { SQL } from 'bun';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import type { Application } from '#core/contracts/application';
import type { PersistenceInvocation, SelectedSession } from '#core/contracts/persistence';
import { createServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import type { DatabaseSession } from '#core/database/session';
import {
	createOutboxWorkerTransport,
	createSqlOutboxBindings,
	type DurableListener,
} from '#core/events/outbox/index';
import { createApplication } from '#core/runtime/application';
import { currentWorkspace } from '#core/workspace/workspaceContext';

import { pruneRows, pruningRules } from '../../src/bootstrap/retention';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { bounded, deferred } from '../fixtures/applicationOwnershipSupport';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';

const operationsSession = createServiceToken<DatabaseSession>('outbox.operations');

const sessionOf = (pool: 'main' | 'operations') =>
	pool === 'operations' ? operationsSession : undefined;

function contains(error: unknown, target: unknown): boolean {
	return (
		error === target ||
		(error instanceof AggregateError && error.errors.some((child) => contains(child, target))) ||
		(error instanceof Error && error.cause !== undefined && contains(error.cause, target))
	);
}

async function withOperations(
	work: (fixture: Awaited<ReturnType<typeof operationsFixture>>) => Promise<void>,
	leaseMs?: number,
) {
	await withIsolatedPostgres(async (database) => {
		const fixture = await operationsFixture(database.url, leaseMs);

		try {
			await work(fixture);
		} finally {
			await fixture.close();
		}
	}, 'outbox_ops');
}

async function operationsFixture(url: string, leaseMs?: number) {
	const admin = new SQL({ ...postgresUrlOptions(url), max: 2 });

	const suffix = crypto.randomUUID().replaceAll('-', '');

	const appRole = `outbox_app_${suffix}`;

	const operationsRole = `outbox_ops_${suffix}`;

	const password = crypto.randomUUID();

	let application: Application | undefined;

	let foreign: Application | undefined;

	try {
		await admin.unsafe(`CREATE ROLE ${appRole} LOGIN PASSWORD '${password}' NOBYPASSRLS`);
		await admin.unsafe(`CREATE ROLE ${operationsRole} LOGIN PASSWORD '${password}' BYPASSRLS`);
		await createOutboxMigration('operations', { rls: true }).up(admin);
		await admin.unsafe(`CREATE TABLE workspaces (id INTEGER PRIMARY KEY, slug TEXT NOT NULL);
			INSERT INTO workspaces VALUES (1, 'first'), (2, 'second');
			CREATE TABLE effects (event_id TEXT PRIMARY KEY, workspace_id INTEGER);
			ALTER TABLE effects ENABLE ROW LEVEL SECURITY;
			ALTER TABLE effects FORCE ROW LEVEL SECURITY;
			CREATE POLICY workspace_effect ON effects USING (
				workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::integer OR
				(workspace_id IS NULL AND NULLIF(current_setting('app.workspace_id', true), '') IS NULL));
			CREATE FUNCTION reject_outbox_bypass() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF current_setting('app.bypass_rls', true) = 'true' THEN
					RAISE EXCEPTION 'Outbox operations must not set the bypass GUC';
				END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER no_outbox_bypass BEFORE INSERT OR UPDATE ON strata_outbox_delivery
				FOR EACH ROW EXECUTE FUNCTION reject_outbox_bypass();
			GRANT USAGE ON SCHEMA public TO ${appRole}, ${operationsRole};
			GRANT SELECT, INSERT, UPDATE ON strata_outbox_event, strata_outbox_delivery,
				effects, workspaces TO ${appRole}, ${operationsRole};
			GRANT DELETE ON strata_outbox_event TO ${operationsRole};`);
		const appUrl = new URL(url);

		appUrl.username = appRole;
		appUrl.password = password;
		const operationsUrl = new URL(url);

		operationsUrl.username = operationsRole;
		operationsUrl.password = password;
		const connections = {
			main: { url: appUrl.href, max: 2 },
			operations: {
				connection: { url: operationsUrl.href, max: 2 },
				token: operationsSession,
			},
		};

		const route: {
			operations: 'operations' | 'main' | 'foreign';
			listener: 'main' | 'operations';
		} = { operations: 'operations', listener: 'main' };

		const phases: string[] = [];

		const handling = {
			run: (async (event, { database }) => {
				await database.execute({
					text: 'INSERT INTO effects VALUES ($1, $2)',
					params: [event.id, event.workspaceId],
				});
			}) satisfies DurableListener['handle'],
		};

		const originalInvoke: PersistenceInvocation = (envelope, work, options) => {
			assert.ok(application);

			return createPersistenceInvocation(application, sessionOf(route.listener))(
				envelope,
				work,
				options,
			);
		};

		const operationsInvoke: PersistenceInvocation = (envelope, work, options) => {
			const owner = route.operations === 'foreign' ? foreign : application;

			assert.ok(owner);

			if (envelope.actor?.kind === 'system') {
				phases.push(envelope.actor.policy);
			}

			return createPersistenceInvocation(
				owner,
				sessionOf(route.operations === 'foreign' ? 'operations' : route.operations),
			)(envelope, work, options);
		};

		const selectedOperations = { connection: 'operations', invoke: operationsInvoke };

		const bindings = createSqlOutboxBindings({
			connection: 'main',
			invoke: originalInvoke,
			operations: selectedOperations,
			workspaces: true,
			leaseMs,
			retryDelayMs: 5,
			maxAttempts: 2,
			resolveWorkspace: async (database, id) => {
				const [row] = await database.execute<{ id: number; slug: string; role: string }>({
					text: 'SELECT id, slug, current_user AS role FROM workspaces WHERE id = $1',
					params: [id],
				});

				assert.equal(row?.role, operationsRole);

				return row ? { id: row.id, slug: row.slug } : null;
			},
			listeners: [
				{
					name: 'effect',
					event: 'created',
					async handle(event, context) {
						const [identity] = await context.database.execute<{
							role: string;
							workspace: string | null;
							bypass: string | null;
						}>({
							text: `SELECT current_user AS role,
								current_setting('app.workspace_id', true) AS workspace,
								current_setting('app.bypass_rls', true) AS bypass`,
							params: [],
						});

						assert.equal(identity?.role, event.workspaceId === null ? operationsRole : appRole);
						assert.equal(identity?.workspace || null, event.workspaceId?.toString() ?? null);
						assert.notEqual(identity?.bypass, 'true');
						assert.equal(currentWorkspace()?.id ?? null, event.workspaceId);
						await handling.run(event, context);
					},
				},
			],
		});

		// Nested configuration is captured at binding time, not consulted again by workers.
		selectedOperations.connection = 'changed';
		const worker = createOutboxWorkerTransport(bindings.token, { pollMs: 5 });

		const databaseBindings = createDatabaseBindings({
			...connections,
			preparation: [bindings.token],
		});

		application = createApplication({
			providers: [],
			services: [...bindings.services, ...databaseBindings],
			transports: [worker.transport],
		});
		await application.start();
		const owner = application;

		const invoke = createPersistenceInvocation(owner);

		const operations = createPersistenceInvocation(owner, operationsSession);

		const outbox = await owner.run((scope) => scope.resolve(bindings.token));

		const publish = (id: string, workspaceId: number | null) =>
			invoke(
				{ kind: 'command', ...(workspaceId === null ? {} : { workspace: { id: workspaceId } }) },
				({ database, policy }) => {
					const persist = (transaction: Parameters<typeof outbox.publish>[0]) =>
						outbox.publish(transaction, 'created', {}, { id, workspaceId });

					return workspaceId === null
						? database.transaction(persist)
						: policy.run(database, { kind: 'workspace', workspaceId }, persist);
				},
			);

		const delivery = (id: string) =>
			operations({ kind: 'command' }, ({ database }) => outbox.getDelivery(database, id, 'effect'));

		return {
			admin,
			owner,
			invoke,
			operations,
			outbox,
			worker,
			route,
			phases,
			handling,
			publish,
			delivery,
			async openForeign() {
				foreign = createApplication({
					providers: [],
					services: createDatabaseBindings(connections),
				});
				await foreign.start();

				return createPersistenceInvocation(foreign, operationsSession);
			},
			async close() {
				try {
					assert.equal((await owner.stop()).successful, true);

					if (foreign) {
						assert.equal((await foreign.stop()).successful, true);
					}
				} finally {
					await admin.unsafe(`DROP OWNED BY ${appRole}, ${operationsRole}`);
					await admin.unsafe(`DROP ROLE ${appRole}, ${operationsRole}`);
					await admin.close();
				}
			},
		};
	} catch (error) {
		await application?.stop();
		await foreign?.stop();
		await admin.unsafe(`DROP OWNED BY ${appRole}, ${operationsRole}`).catch(() => {});
		await admin.unsafe(`DROP ROLE IF EXISTS ${appRole}, ${operationsRole}`).catch(() => {});
		await admin.close();
		throw error;
	}
}

test('outbox pruning deletes only fully completed events through the RLS operations owner', () =>
	withOperations(async ({ admin, operations, outbox, publish, delivery }) => {
		const ids = [
			'oldest',
			'older',
			'old',
			'failed',
			'pending',
			'processing',
			'recent',
			'unknown',
			'eight-days',
		];

		for (const [index, id] of ids.entries()) {
			await publish(id, (index % 2) + 1);
		}

		await admin.unsafe(`UPDATE strata_outbox_event SET created_at = 100;
			UPDATE strata_outbox_event SET created_at = 1 WHERE id = 'oldest';
			UPDATE strata_outbox_event SET created_at = 2 WHERE id = 'older';
			UPDATE strata_outbox_delivery SET status = 'completed', completed_at = 100;
			INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at)
				VALUES ('failed', 'other', 'failed', 2, 100),
				('pending', 'other', 'pending', 2, 100), ('processing', 'other', 'processing', 2, 100);
			UPDATE strata_outbox_delivery SET completed_at = 32503680000000 WHERE event_id = 'recent';
			UPDATE strata_outbox_delivery SET completed_at =
				(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint - 691200000 WHERE event_id = 'eight-days';
			UPDATE strata_outbox_delivery SET completed_at = NULL WHERE event_id = 'unknown';`);
		const retentionIndex = async () =>
			(await admin.unsafe("SELECT to_regclass('strata_outbox_retention')::text AS name"))[0]?.name;

		// The outbox migration creates the index pruning scans.
		expect(await retentionIndex()).toBe('strata_outbox_retention');

		const prune = async (days: number) => {
			const [events] = await pruneRows(
				pruningRules(
					{ accounts: false, billing: false, webhooks: false },
					{ RETENTION_DAYS: String(days) },
				).records.filter(({ table }) => table === 'strata_outbox_event'),
				{ invoke: operations, envelope: { kind: 'command' } },
			);

			return events?.count;
		};

		await admin.begin(async (transaction) => {
			await transaction.unsafe("SELECT id FROM strata_outbox_event WHERE id='oldest' FOR UPDATE");
			// A locked event is passed over.
			expect(await prune(30)).toBe(2);
			expect(await delivery('older')).toBeNull();
			expect(await delivery('oldest')).toMatchObject({ status: 'completed' });
		});
		expect(await prune(30)).toBe(1);
		expect(await delivery('oldest')).toBeNull();
		expect(await delivery('eight-days')).not.toBeNull();
		expect(await prune(7)).toBe(1);
		expect(await prune(7)).toBe(0);
		expect(
			Array.from(await admin.unsafe('SELECT id FROM strata_outbox_event ORDER BY id')),
		).toEqual(['failed', 'pending', 'processing', 'recent', 'unknown'].map((id) => ({ id })));
		await expect(outbox.retry('failed', 'other')).rejects.toThrow(
			'No listener "other" is registered for "created". Registered: effect.',
		);
	}));

test('a two-pool outbox with workspaces retains publication, observation and listener scopes', () =>
	withOperations(async (fixture) => {
		const { admin, invoke, operations, outbox, publish, delivery } = fixture;

		await publish('workspace-first', 1);
		await publish('workspace-second', 2);
		await publish('global', null);
		expect(await delivery('workspace-first')).toMatchObject({ status: 'pending', attempts: 0 });
		await invoke({ kind: 'command' }, async ({ database }) => {
			expect(await outbox.getDelivery(database, 'workspace-first', 'effect')).toBeNull();
			expect(await outbox.getDelivery(database, 'global', 'effect')).not.toBeNull();
		});
		await invoke({ kind: 'command', workspace: { id: 1 } }, ({ database, policy }) =>
			policy.run(database, { kind: 'workspace', workspaceId: 1 }, async (selected) => {
				expect(await outbox.getDelivery(selected, 'workspace-first', 'effect')).not.toBeNull();
				expect(await outbox.getDelivery(selected, 'workspace-second', 'effect')).toBeNull();
			}),
		);

		const abort = new Error('Abort the original publication transaction');

		await assert.rejects(
			invoke({ kind: 'command', workspace: { id: 1 } }, ({ database, policy }) =>
				policy.run(database, { kind: 'workspace', workspaceId: 1 }, async (selected) => {
					await outbox.publish(selected, 'created', {}, { id: 'aborted', workspaceId: 1 });
					await selected.execute({
						text: 'INSERT INTO effects VALUES ($1, $2)',
						params: ['aborted-effect', 1],
					});
					throw abort;
				}),
			),
			(error) => contains(error, abort),
		);
		expect(await delivery('aborted')).toBeNull();
		expect(await admin`SELECT id FROM strata_outbox_event WHERE id = 'aborted'`).toEqual([]);
		expect(await admin`SELECT event_id FROM effects`).toEqual([]);

		for (const selectedInvoke of [invoke, operations]) {
			await selectedInvoke({ kind: 'command' }, ({ database }) =>
				database.transaction(async () => {
					await expect(outbox.processNext()).rejects.toThrow('outside business transactions');
					await expect(outbox.retry('global', 'effect')).rejects.toThrow(
						'outside business transactions',
					);
					await expect(outbox.work({ signal: new AbortController().signal })).rejects.toThrow(
						'outside business transactions',
					);
					for (const operation of [
						() => outbox.listFailed(),
						() => outbox.listUnregistered(),
						() => outbox.forget('effect'),
					]) {
						await expect(operation()).rejects.toThrow('outside business transactions');
					}
				}),
			);
		}

		await operations({ kind: 'command' }, ({ database }) =>
			database.transaction(async (selected) => {
				await expect(
					outbox.publish(selected, 'created', {}, { id: 'wrong-pool', workspaceId: null }),
				).rejects.toThrow('scope');
			}),
		);
		for (const taken of [true, true, true, false]) {
			expect(await outbox.processNext()).toBe(taken);
		}

		expect(await admin`SELECT event_id, workspace_id FROM effects ORDER BY event_id`).toEqual([
			{ event_id: 'global', workspace_id: null },
			{ event_id: 'workspace-first', workspace_id: 1 },
			{ event_id: 'workspace-second', workspace_id: 2 },
		]);
		for (const id of ['global', 'workspace-first', 'workspace-second']) {
			expect(await delivery(id)).toMatchObject({ status: 'completed', attempts: 1 });
		}
	}));

test('deliveries that one worker runs at once each stay in their own workspace', () =>
	withOperations(async ({ admin, outbox, publish, handling }) => {
		const events = [
			{ event_id: 'first', workspace_id: 1 },
			{ event_id: 'none', workspace_id: null },
			{ event_id: 'second', workspace_id: 2 },
		];

		const seen: unknown[] = [];

		const allHeld = deferred();

		let held = 0;

		handling.run = async (event, { database }) => {
			if (++held === events.length) {
				allHeld.resolve();
			}

			await allHeld.promise;
			const [scope] = await database.execute<{ workspace_id: string | null }>({
				text: "SELECT NULLIF(current_setting('app.workspace_id', true), '') AS workspace_id",
				params: [],
			});

			seen.push([event.id, event.workspaceId, currentWorkspace()?.id ?? null, scope?.workspace_id]);
			await database.execute({
				text: 'INSERT INTO effects VALUES ($1, $2)',
				params: [event.id, event.workspaceId],
			});
		};

		for (const { event_id, workspace_id } of events) {
			await publish(event_id, workspace_id);
		}

		const stop = new AbortController();

		const running = outbox.work({ signal: stop.signal, concurrency: events.length });

		try {
			await Promise.race([allHeld.promise, running]);
		} finally {
			allHeld.resolve();
			stop.abort();
			await running;
		}

		expect(seen.toSorted()).toEqual([
			['first', 1, 1, '1'],
			['none', null, null, null],
			['second', 2, 2, '2'],
		]);
		expect(await admin`SELECT event_id, workspace_id FROM effects ORDER BY event_id`).toEqual(
			events,
		);
		expect(
			await admin`SELECT status, attempts, count(*)::int FROM strata_outbox_delivery GROUP BY 1, 2`,
		).toEqual([{ status: 'completed', attempts: 1, count: 3 }]);
	}));

test('operations workers retry, requeue and renew global listener leases without a bypass GUC', () =>
	withOperations(async (fixture) => {
		const { admin, outbox, publish, delivery, handling, worker } = fixture;

		handling.run = async (event, { database }) => {
			await database.execute({
				text: 'INSERT INTO effects VALUES ($1, $2)',
				params: [event.id, event.workspaceId],
			});
			throw new Error('Temporary listener failure');
		};
		await publish('retry-global', null);
		expect(await outbox.processNext()).toBe(true);
		expect(await delivery('retry-global')).toMatchObject({ status: 'pending', attempts: 1 });
		await admin`UPDATE strata_outbox_delivery SET available_at = 0`;
		expect(await outbox.processNext()).toBe(true);
		expect(await delivery('retry-global')).toMatchObject({ status: 'failed', attempts: 2 });
		expect(await admin`SELECT event_id FROM effects`).toEqual([]);
		expect(await outbox.retry('retry-global', 'effect')).toBe(true);
		expect(await outbox.retry('retry-global', 'effect')).toBe(false);
		const entered = deferred();

		const release = deferred();

		handling.run = async (event, { database, signal }) => {
			entered.resolve();
			await release.promise;
			signal.throwIfAborted();
			await database.execute({
				text: 'INSERT INTO effects VALUES ($1, $2)',
				params: [event.id, event.workspaceId],
			});
		};
		const running = worker.start();

		try {
			await bounded(entered.promise);
			const [initial] = await admin<
				{ lease_until: string }[]
			>`SELECT lease_until FROM strata_outbox_delivery WHERE event_id = 'retry-global'`;

			for (let until = initial?.lease_until; until === initial?.lease_until;) {
				await Bun.sleep(5);
				const [current] = await admin<
					{ lease_until: string }[]
				>`SELECT lease_until FROM strata_outbox_delivery WHERE event_id = 'retry-global'`;

				until = current?.lease_until;
			}

			expect(fixture.phases).toContain('outbox.renew');
			release.resolve();
			while ((await delivery('retry-global'))?.status === 'processing') {
				await Bun.sleep(5);
			}

			expect(await delivery('retry-global')).toMatchObject({
				status: 'completed',
				attempts: 1,
			});
			expect(await admin`SELECT event_id FROM effects`).toEqual([{ event_id: 'retry-global' }]);
		} finally {
			release.resolve();
			await bounded(worker.stop());
			await bounded(running);
			await bounded(worker.completion);
		}
	}, 3_000));

test('operations reject foreign apps and pools, retaining workspace listener ownership', () =>
	withOperations(async (fixture) => {
		const { outbox, operations, publish, delivery, route, admin } = fixture;

		await publish('owned', 1);
		const foreign = await fixture.openForeign();

		for (const selection of ['main', 'foreign'] as const) {
			route.operations = selection;
			await expect(outbox.processNext()).rejects.toThrow('scope');
			await expect(outbox.retry('owned', 'effect')).rejects.toThrow('scope');
			await expect(outbox.work({ signal: new AbortController().signal })).rejects.toThrow('scope');
			expect(await delivery('owned')).toMatchObject({ status: 'pending', attempts: 0 });
		}

		route.operations = 'operations';
		await foreign({ kind: 'command' }, async ({ database }) => {
			await expect(outbox.getDelivery(database, 'owned', 'effect')).rejects.toThrow('scope');
			await database.transaction(async (selected) => {
				await expect(
					outbox.publish(selected, 'created', {}, { workspaceId: null }),
				).rejects.toThrow('scope');
			});
		});

		let expired: SelectedSession | undefined;

		await operations({ kind: 'command' }, async ({ database }) => {
			expired = database;
		});
		assert.ok(expired);
		await expect(outbox.getDelivery(expired, 'owned', 'effect')).rejects.toThrow(
			'APPLICATION_SCOPE_EXPIRED',
		);

		route.listener = 'operations';
		expect(await outbox.processNext()).toBe(true);
		expect(await delivery('owned')).toMatchObject({ status: 'pending', attempts: 1 });
		expect(await admin`SELECT event_id FROM effects`).toEqual([]);
		route.listener = 'main';
		await admin`UPDATE strata_outbox_delivery SET available_at = 0`;
		expect(await outbox.processNext()).toBe(true);
		expect(await delivery('owned')).toMatchObject({ status: 'completed', attempts: 2 });
		expect(await admin`SELECT event_id FROM effects`).toEqual([{ event_id: 'owned' }]);
	}));
