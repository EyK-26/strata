import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createScheduledRuns, runDueScheduledTasks, type Schedule } from '#core/scheduler/schedule';

/**
 * Run the real due tasks for a supplied instant. Their claims are kept in the database of
 * `invoke`: the operations login's with workspaces, which alone reaches them.
 */
export function runTestSchedule(
	schedule: Schedule,
	now: Date,
	invoke: PersistenceInvocation,
): Promise<number> {
	const runs = createScheduledRuns((text, params) =>
		invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'scheduler.task' } },
			({ database }) => database.execute({ text, params }),
		),
	);

	return runDueScheduledTasks(schedule, now, { runs });
}
