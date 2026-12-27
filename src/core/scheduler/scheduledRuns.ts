/**
 * The claims on scheduled tasks, one `scheduled_run` row per task. The database's clock decides
 * when a lease has run out, so hosts need not agree on the time.
 */

/** One claim of one occurrence: the minute the task is due, in milliseconds since the epoch. */
type ScheduledRun = {
	readonly task: string;
	readonly occurrence: number;
	readonly token: string;
};

interface ScheduledRuns {
	/**
	 * Claims the oldest of the due minutes (ascending) that lies after the task's last finished
	 * one. Nothing while the task's lease is held, or once all of them have finished. A lease
	 * that ran out is taken over.
	 */
	claim(task: string, due: readonly number[], leaseMs: number): Promise<ScheduledRun | undefined>;
	/** True while the claim is still this one. */
	renew(run: ScheduledRun, leaseMs: number): Promise<boolean>;
	/** Ends the lease and keeps the occurrence, and every earlier one, from running again. */
	finish(run: ScheduledRun): Promise<boolean>;
	/** Ends the lease of a claim whose task never started, so that another runner may claim it. */
	release(run: ScheduledRun): Promise<void>;
}

/** Runs one statement by itself, committed on return, and gives its rows. */
type ScheduledRunsQuery = (
	text: string,
	params: readonly unknown[],
) => Promise<readonly Readonly<Record<string, unknown>>[]>;

const leaseEnd = (parameter: string) =>
	`now() + ${parameter}::double precision * INTERVAL '1 millisecond'`;

// $2 lists the due minutes, so that the row, not the caller, picks the oldest one still open.
const CLAIM = `INSERT INTO scheduled_run AS run (task, occurrence, token, lease_until)
VALUES ($1, split_part($2, ',', 1)::bigint, $3, ${leaseEnd('$4')})
ON CONFLICT (task) DO UPDATE
SET occurrence = (SELECT min(minute) FROM unnest(string_to_array($2, ',')::bigint[]) AS minute
	WHERE minute > run.finished),
	token = EXCLUDED.token, lease_until = EXCLUDED.lease_until
WHERE run.lease_until < now() AND run.finished < split_part($2, ',', -1)::bigint
RETURNING occurrence`;

const RENEW = `UPDATE scheduled_run SET lease_until = ${leaseEnd('$3')}
WHERE task = $1 AND token = $2 RETURNING task`;

const FINISH = `UPDATE scheduled_run SET finished = occurrence, lease_until = '-infinity'
WHERE task = $1 AND token = $2 RETURNING task`;

const RELEASE = `UPDATE scheduled_run SET lease_until = '-infinity'
WHERE task = $1 AND token = $2 RETURNING task`;

function createScheduledRuns(query: ScheduledRunsQuery): ScheduledRuns {
	const changed = async (text: string, params: readonly unknown[]) =>
		(await query(text, params)).length === 1;

	return Object.freeze({
		async claim(task: string, due: readonly number[], leaseMs: number) {
			const token = crypto.randomUUID();

			const [row] = await query(CLAIM, [task, due.join(','), token, leaseMs]);

			// A BIGINT arrives as a string.
			return row ? { task, token, occurrence: Number(row.occurrence) } : undefined;
		},
		renew: ({ task, token }: ScheduledRun, leaseMs: number) =>
			changed(RENEW, [task, token, leaseMs]),
		finish: ({ task, token }: ScheduledRun) => changed(FINISH, [task, token]),
		async release({ task, token }: ScheduledRun) {
			await changed(RELEASE, [task, token]);
		},
	});
}

export type { ScheduledRun, ScheduledRuns, ScheduledRunsQuery };
export { createScheduledRuns };
