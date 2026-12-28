import type { ExecutionEnvelope } from '#core/contracts/application';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createBunSqlPool } from '#core/database/postgresNative';
import type {
	DatabaseConnectionOptions,
	DatabaseSession,
	TransactionSession,
} from '#core/database/session';
import { appLogger } from '#core/logging/logger';
import { failureDiagnostics } from '#core/logging/transportErrorCodes';
import {
	createScheduledRuns,
	Schedule,
	type ScheduledRuns,
	type ScheduledTaskContext,
	type ScheduledTaskOptions,
} from '#core/scheduler/schedule';
import type { WorkspaceContext } from '#core/workspace/workspaceContext';
import { runWithWorkspaceDatabase } from '#core/workspace/workspaceDatabaseScope';

import { forEachActiveWorkspace } from './activeWorkspaces';
import { pruneRows, type PruneRule } from './retention';

/** How many failures the summary of a run names. */
const REPORTED_FAILURES = 10;

interface AppScheduleOptions {
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly auditExport: (signal?: AbortSignal) => Promise<number>;
	/** The connection that reaches every workspace's rows, and what it deletes. */
	readonly pruning?: {
		readonly invoke: PersistenceInvocation;
		readonly credentials: readonly PruneRule[];
		readonly records: readonly PruneRule[];
	};
	readonly invoke: PersistenceInvocation;
	readonly operations?: PersistenceInvocation;
}

function taskEnvelope(
	context: ScheduledTaskContext,
	workspace?: WorkspaceContext,
): ExecutionEnvelope {
	return {
		kind: 'job',
		externalId: context.occurrenceId,
		signal: context.signal,
		actor: { kind: 'system', policy: 'scheduler.task' },
		metadata: { taskName: context.taskName },
		...(workspace ? { workspace: { id: workspace.id } } : {}),
	};
}

function pruneTask(invoke: PersistenceInvocation, rules: readonly PruneRule[]) {
	return async (context: ScheduledTaskContext) => {
		await pruneRows(rules, {
			invoke,
			envelope: {
				...taskEnvelope(context),
				actor: { kind: 'system', policy: 'retention.prune' },
			},
			check: async () => {
				context.signal.throwIfAborted();
				await context.assertOwnership();
				context.signal.throwIfAborted();
			},
		});
	};
}

class ApplicationSchedule extends Schedule {
	constructor(
		private readonly invoke: PersistenceInvocation,
		private readonly operations?: PersistenceInvocation,
	) {
		super();
	}
	task(
		expression: string,
		name: string,
		run: (context: ScheduledTaskContext & { database: DatabaseSession }) => void | Promise<void>,
		options?: ScheduledTaskOptions,
	): this {
		return this.command(
			expression,
			name,
			(context) =>
				this.invoke(taskEnvelope(context), ({ database }) => run({ ...context, database })),
			options,
		);
	}

	forEachWorkspace(
		expression: string,
		name: string,
		run: (
			context: ScheduledTaskContext & {
				database: TransactionSession;
				workspace: Readonly<WorkspaceContext>;
			},
		) => void | Promise<void>,
		options?: ScheduledTaskOptions,
	): this {
		const operations = this.operations;

		if (!operations) {
			throw new Error('Workspace scheduling requires an operations invocation.');
		}

		return this.command(
			expression,
			name,
			async (context) => {
				const check = async () => {
					context.signal.throwIfAborted();
					await context.assertOwnership();
				};

				const reported: { id: number; error: unknown }[] = [];

				let failed = 0;

				await forEachActiveWorkspace(operations, taskEnvelope(context), check, async (row) => {
					const workspace = Object.freeze({ id: row.id, slug: row.slug });

					try {
						await this.invoke(taskEnvelope(context, workspace), ({ database, policy }) =>
							runWithWorkspaceDatabase(database, policy, workspace, async (selected) => {
								context.signal.throwIfAborted();
								await run({ ...context, database: selected, workspace });
								await context.assertOwnership();
							}),
						);
					} catch (error) {
						// A lost lease or an aborted signal is why it failed: nothing more is visited.
						await check();
						appLogger.error('Workspace visit failed', {
							workspaceId: row.id,
							...failureDiagnostics(error),
						});
						failed++;

						if (reported.length < REPORTED_FAILURES) {
							reported.push({ id: row.id, error });
						}
					}
				});

				if (failed) {
					const ids = reported.map(({ id }) => id).join(', ');

					throw new AggregateError(
						reported.map(({ error }) => error),
						`${failed} workspace visit(s) failed; workspace ids: ${ids}${failed > reported.length ? ', ...' : ''}.`,
					);
				}
			},
			options,
		);
	}
}

/** One schedule definition per application; actual tasks enter that owner's existing execution engine. */
export function createAppSchedule(options: AppScheduleOptions): ApplicationSchedule {
	const schedule = new ApplicationSchedule(options.invoke, options.operations);

	if (options.environment.FEATURE_SIEM_EXPORT === 'true') {
		// The exporter reads on the operations connection when the application has one.
		schedule.task('* * * * *', 'audit-export', async ({ signal }) => {
			const exported = await options.auditExport(signal);

			if (exported > 0) {
				appLogger.info(`Exported ${exported} audit log entries to SIEM.`);
			}
		});
	}

	if (options.pruning) {
		const { invoke, credentials, records } = options.pruning;

		if (credentials.length) {
			schedule.command('*/15 * * * *', 'auth-credential-prune', pruneTask(invoke, credentials));
		}

		schedule.command('17 3 * * *', 'prune', pruneTask(invoke, records));
	}

	return schedule;
}

export type { ApplicationSchedule };

type OwnedScheduledRuns = ScheduledRuns & {
	/** The database's time. */
	now(): Promise<Date>;
	close(): Promise<void>;
};

/** The seconds one claim statement may take before its connection counts as dead. */
const CLAIM_TIMEOUT_SECONDS = 5;

/**
 * The claims of `schedule:run`, on one connection of their own: a task that uses the whole
 * application pool keeps its lease. With workspaces this is the operations login. A statement
 * that gets no answer fails, is not sent again, and the next one gets a new connection.
 */
export function openScheduledRuns(database: DatabaseConnectionOptions): OwnedScheduledRuns {
	const open = () => createBunSqlPool({ ...database, max: 1 });

	let connection = open();

	const query = async (text: string, params: readonly unknown[]) => {
		const used = connection;

		const deadline = Promise.withResolvers<never>();

		let seconds = 0;

		// A task that computes for longer than the limit keeps the answer from being read. It costs
		// one tick, however long it takes.
		const timer = setInterval(() => {
			seconds += 1;

			if (seconds < CLAIM_TIMEOUT_SECONDS) {
				return;
			}

			clearInterval(timer);
			deadline.reject(
				Object.assign(new Error('The database did not answer a scheduler claim in time.'), {
					code: 'ETIMEDOUT',
				}),
			);
			connection = open();
			void Promise.allSettled([used.close({ timeout: 0 })]);
		}, 1_000);

		try {
			return await Promise.race([used.unsafe(text, [...params]), deadline.promise]);
		} finally {
			clearInterval(timer);
		}
	};

	return Object.freeze({
		...createScheduledRuns(query),
		async now() {
			const [row] = await query('SELECT extract(epoch FROM now()) * 1000 AS now', []);

			return new Date(Number(row?.now));
		},
		close: () => connection.close(),
	});
}

export type { OwnedScheduledRuns };
