import { AsyncLocalStorage } from 'node:async_hooks';

import { createPersistenceInvocation } from '#bootstrap/persistenceInvocation';
import type { ExecutionEnvelope, ResourceSpec } from '#core/contracts/application';
import type { PersistenceInvocation, ScopedPolicy } from '#core/contracts/persistence';
import { resourceService, type ServiceDeclaration } from '#core/contracts/services';
import { createServiceToken, type ServiceToken } from '#core/contracts/token';
import { createDatabaseBindings } from '#core/database/bindings';
import type {
	DatabaseConnectionOptions,
	DatabaseDefinition,
	DatabaseSession,
	TransactionSession,
} from '#core/database/session';
import { createSqlOutboxBindings, type SqlOutbox } from '#core/events/outbox/index';
import { createApplication } from '#core/runtime/application';

import type {
	Decision,
	RawPin,
	RawPool,
	RawTransaction,
	SqlStatement,
	Terminal,
} from '../../src/core/database/driverPorts';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';

import {
	createIsolatedPostgres,
	isolatedConnection,
	type IsolatedPostgres,
	isolatedPostgresProvider,
} from './isolatedPostgres';
import { sessionSql } from './nativePersistenceApplication';

type OutboxOptions = Omit<
	Parameters<typeof createSqlOutboxBindings>[0],
	'invoke' | 'connection' | 'workspaces'
>;

interface OutboxFaults {
	readonly disposal: { releases: number; discards: number };
	/** Explicit synthetic pre-BEGIN failure, before native SQL; never unknown data evidence. */
	beforeBegin?: (policy: string) => unknown;
	/** Delays the actual owned renewal promise; does not race/adopt/replace its settlement. */
	beforeInvoke?: (envelope: ExecutionEnvelope) => void | Promise<void>;
	afterExecute?: (
		policy: string,
		statement: SqlStatement,
		rows: readonly unknown[],
	) => readonly unknown[] | undefined | Promise<readonly unknown[] | undefined>;
	unknownBegin?: (policy: string) => unknown;
	/** Runs once the callback has decided to commit, before COMMIT is sent. */
	beforeCommit?: (policy: string) => void;
}

interface OutboxFixture {
	readonly outboxes: readonly SqlOutbox[];
	readonly application: ReturnType<typeof createApplication>;
	readonly faults: OutboxFaults;
	readonly db: ReturnType<typeof sessionSql>;
	readonly invoke: PersistenceInvocation;
	run<T>(
		work: (database: DatabaseSession, policy: ScopedPolicy) => T | Promise<T>,
		workspaceId?: number,
	): Promise<T>;
	transaction<T>(
		work: (selected: TransactionSession) => T | Promise<T>,
		workspaceId?: number,
	): Promise<T>;
	publish(outbox: SqlOutbox, id?: string, payload?: unknown, workspaceId?: number): Promise<string>;
	inspect(outbox: SqlOutbox, id: string, listener: string): ReturnType<SqlOutbox['getDelivery']>;
	delivery(): Promise<Array<{ status: string; attempts: number; error_code: string | null }>>;
	migration(operation: 'up' | 'down'): Promise<void>;
}

/**
 * Real app-owned native pool. Synthetic failures are limited to explicitly labeled control faults.
 * Without an explicit `connection`, the application owns a fresh isolated PostgreSQL database:
 * stopping it, by whatever path, drops the database.
 */
async function withOutboxes<T>(
	options: readonly OutboxOptions[],
	work: (fixture: OutboxFixture) => T | Promise<T>,
	configuration: {
		connection?: DatabaseConnectionOptions;
		operations?: DatabaseConnectionOptions;
		workspaces?: boolean;
		migrate?: boolean;
		models?: DatabaseDefinition['models'];
		services?: readonly ServiceDeclaration[];
		prepare?: (bindings: readonly ReturnType<typeof createSqlOutboxBindings>[]) => {
			services?: readonly ServiceDeclaration[];
			models?: DatabaseDefinition['models'];
			modelEffects?: DatabaseDefinition['modelEffects'];
		};
	} = {},
): Promise<T> {
	let isolated: IsolatedPostgres | undefined;

	let connection = configuration.connection;

	if (connection === undefined) {
		isolated = await createIsolatedPostgres('b2_outbox');
		connection = isolatedConnection(isolated);
	}

	let application!: ReturnType<typeof createApplication>;

	let primary: { error: unknown } | undefined;

	try {
		const workspaces =
			configuration.workspaces ?? options.some((option) => option.resolveWorkspace);

		// Isolated protocol fixtures own two pools; external RLS fixtures supply their operator login.
		const operations =
			configuration.operations ?? (isolated && workspaces ? { ...connection } : undefined);

		const operationsSession = createServiceToken<DatabaseSession>('fixture.outbox.operations');

		const faults: OutboxFaults = { disposal: { releases: 0, discards: 0 } };

		const policy = new AsyncLocalStorage<string>();

		const selectedInvoke =
			(selection?: ServiceToken<DatabaseSession>): PersistenceInvocation =>
			async (envelope, callback, executionOptions) => {
				await faults.beforeInvoke?.(envelope);
				const actorPolicy =
					envelope.actor?.kind === 'system' ? envelope.actor.policy : 'fixture.business';

				return policy.run(actorPolicy, () =>
					createPersistenceInvocation(application, selection)(envelope, callback, executionOptions),
				);
			};

		const invoke = selectedInvoke();

		const invokeOperations = selectedInvoke(operationsSession);

		const bindings = options.map((option) =>
			createSqlOutboxBindings({
				...option,
				invoke,
				connection: 'main',
				workspaces,
				...(operations
					? { operations: { connection: 'operations', invoke: invokeOperations } }
					: {}),
			}),
		);

		const prepared = configuration.prepare?.(bindings);

		const database = createDatabaseBindings({
			main: connection,
			...(operations ? { operations: { connection: operations, token: operationsSession } } : {}),
			preparation: bindings.map((binding) => binding.token),
			models: [...(configuration.models ?? []), ...(prepared?.models ?? [])],
			...(prepared?.modelEffects ? { modelEffects: prepared.modelEffects } : {}),
		});

		const resources = database
			.filter((declaration) => declaration.kind === 'resource')
			.filter(
				(declaration) =>
					declaration.token.name === 'core.database.pool.main' ||
					(operations !== undefined && declaration.token.name === 'core.database.pool.operations'),
			);

		if (resources.length === 0) {
			throw new Error('Missing native outbox pool resource.');
		}

		const overrides = resources.map((resource) =>
			resourceService(resource.token as ServiceToken<RawPool>, {
				lifetime: 'application',
				dependencies: resource.dependencies,
				create: (...dependencies) => {
					const descriptor = resource.create(...(dependencies as never[])) as ResourceSpec<RawPool>;

					return {
						...descriptor,
						open: async (signal) => {
							const opened = await descriptor.open(signal);

							if (!opened.ok) {
								return opened;
							}

							const native = opened.value;

							const pool: RawPool = {
								execute: (statement) => native.execute(statement),
								close: () => native.close(),
								checkout: async (checkout) => {
									const acquired = await native.checkout(checkout);

									if (!acquired.ok) {
										return acquired;
									}

									const pin = acquired.value;

									const observed: RawPin = {
										async begin<R>(
											callback: (tx: RawTransaction) => Promise<Decision<R>>,
										): Promise<Terminal<R>> {
											const actor = policy.getStore() ?? 'fixture.business';

											const unknown = faults.unknownBegin?.(actor);

											if (unknown !== undefined) {
												throw unknown;
											}

											const error = faults.beforeBegin?.(actor);

											if (error !== undefined) {
												return {
													data: 'not-started',
													nativeState: 'idle',
													stage: { kind: 'callback-not-entered' },
													phases: [
														{
															phase: 'begin',
															acknowledgement: 'proven-not-applied',
															failure: { error },
														},
													],
													failure: { error },
												};
											}

											const observe = faults.afterExecute;

											const decide = async (transaction: RawTransaction) => {
												const decision = await callback(transaction);

												if (decision.finish === 'commit') {
													faults.beforeCommit?.(actor);
												}

												return decision;
											};

											return observe
												? pin.begin((transaction) =>
														decide({
															savepoint: transaction.savepoint.bind(transaction),
															async execute<Row>(statement: SqlStatement) {
																const rows = await transaction.execute<Row>(statement);

																const observed = await observe(actor, statement, rows);

																return (observed as readonly Row[] | undefined) ?? rows;
															},
														}),
													)
												: pin.begin(decide);
										},
										release: () => {
											faults.disposal.releases++;

											return pin.release();
										},
										discard: () => {
											faults.disposal.discards++;

											return pin.discard();
										},
									};

									return { ok: true, value: observed };
								},
							};

							return { ok: true, value: pool };
						},
					} satisfies ResourceSpec<RawPool>;
				},
			}),
		);

		application = createApplication({
			providers: isolated ? [isolatedPostgresProvider(isolated)] : [],
			services: [
				...database,
				...bindings.flatMap((binding) => binding.services),
				...(configuration.services ?? []),
				...(prepared?.services ?? []),
			],
			overrides,
		});
		await application.start();
		const outboxes = await application.run((scope) =>
			bindings.map((binding) => scope.resolve(binding.token)),
		);

		const run: OutboxFixture['run'] = (callback, workspaceId) =>
			invoke(
				{
					kind: 'command',
					actor: { kind: 'system', policy: 'outbox.fixture' },
					...(workspaceId ? { workspace: { id: workspaceId } } : {}),
				},
				(ports) => callback(ports.database, ports.policy),
			);

		const transaction: OutboxFixture['transaction'] = (callback, workspaceId) =>
			run(
				(selected, scoped) =>
					workspaces && workspaceId !== undefined
						? scoped.run(selected, { kind: 'workspace', workspaceId }, callback)
						: selected.transaction(callback),
				workspaceId,
			);

		const operate: OutboxFixture['run'] = (callback) =>
			invokeOperations({ kind: 'command' }, (ports) => callback(ports.database, ports.policy));

		const inspect = operations ? operate : run;

		const db: ReturnType<typeof sessionSql> = {
			unsafe: <R>(text: string, params: readonly unknown[] = []) =>
				inspect((selected) => selected.execute<R>({ text, params })).then((rows) => [...rows]),
		};

		const migration = createOutboxMigration('outbox-fixture');

		const migrate = (operation: 'up' | 'down') =>
			run((selected) => migration[operation](sessionSql(selected)));

		if (configuration.migrate !== false) {
			await migrate('up');
		}

		return await work({
			application,
			outboxes,
			faults,
			db,
			invoke,
			run,
			transaction,
			publish: (outbox, id = 'order:1', payload: unknown = { amount: 100 }, workspaceId) =>
				transaction(
					(selected) =>
						outbox.publish(selected, 'orders.created', payload, {
							id,
							workspaceId: workspaceId ?? null,
						}),
					workspaceId,
				),
			inspect: (outbox, id, listener) =>
				inspect((selected) => outbox.getDelivery(selected, id, listener)),
			delivery: () => db.unsafe('SELECT * FROM strata_outbox_delivery ORDER BY listener_name'),
			migration: migrate,
		});
	} catch (error) {
		primary = { error };
		throw error;
	} finally {
		await cleanup();
	}
	async function cleanup(): Promise<void> {
		const failures: unknown[] = [];

		try {
			const stopped = application ? await application.stop() : undefined;

			if (stopped && !stopped.successful) {
				failures.push(Error('Outbox fixture shutdown was not confirmed clean.'));
			}
		} catch (error) {
			failures.push(error);
		}
		try {
			// Idempotent: the application's provider drops it too when the application stopped.
			await isolated?.drop();
		} catch (error) {
			failures.push(error);
		}

		if (failures.length) {
			throw new AggregateError(
				[...(primary ? [primary.error] : []), ...failures],
				'Outbox fixture failed.',
			);
		}
	}
}

export type { OutboxFixture, OutboxOptions };
export { withOutboxes };
