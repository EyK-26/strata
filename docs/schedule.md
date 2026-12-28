# Schedule

Tasks that run on a timetable are registered in `src/schedule.ts`. Your system starts `schedule:run` every minute.

```ts
// src/schedule.ts
import type { ModuleServices } from '@getstrata/framework/application';
import { type ApplicationSchedule, every } from '@getstrata/framework/schedule';

export default (schedule: ApplicationSchedule, { cache }: ModuleServices) => {
	schedule.task(every.dayAt('03:00'), 'reports.build', async ({ database, signal }) => {
		signal.throwIfAborted();
		await database.execute({ text: 'SELECT 1', params: [] });
	});
	schedule.task('*/15 * * * *', 'rates.refresh', async () => {
		await cache.forget('rates');
	});
};
```

```sh
bun strata schedule:list
bun strata schedule:run
```

In cron, `* * * * * cd /srv/shop && bun strata schedule:run`. The web server does not run the schedule. `bun strata make:task PruneReports` writes `src/schedule/PruneReports.ts`; call its `register` function from `src/schedule.ts`.

## Times

Use a five-field cron expression (`@hourly`, `@daily`, `@weekly`, `@monthly` and `@yearly` work) or a helper:

| Helper                      | Runs                                         |
| --------------------------- | -------------------------------------------- |
| `every.minutes(15)`         | Every 15 minutes. The number must divide 60. |
| `every.hourAt(0)`           | Hourly.                                      |
| `every.dayAt("18:30")`      | Daily.                                       |
| `every.weekdayAt("09:15")`  | Monday to Friday.                            |
| `every.weekOn(1, "08:00")`  | Weekly; 0 is Sunday.                         |
| `every.monthOn(1, "08:00")` | Monthly. A missing day is skipped.           |

Times use the time zone of the process (`TZ`). Keep it UTC. In a zone with daylight saving, a fixed time runs once a day; an interval such as `*/20 3` runs one pass of the repeated hour. A time that the clock skips runs as much later as it jumped.

## Tasks

| Call                                    | Use it for                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `task(when, name, handler)`             | Work for the whole application.                                                             |
| `forEachWorkspace(when, name, handler)` | Once per active [workspace](workspaces.md), one after another, each in its own transaction. |
| `command(when, name, handler)`          | Work that needs no database session.                                                        |

The handler gets `database` (and `workspace` in `forEachWorkspace`), `signal`, `occurrenceId`, `scheduledAt` and `assertOwnership()`. Keep names unique and stable.

`forEachWorkspace` goes on past a workspace whose handler fails: each failure is logged with the workspace id, and the run then counts as failed. Only a lost lease ends the walk early: after `SIGTERM` the running task, walk included, has `SHUTDOWN_TIMEOUT_MS` to end. The walk is one workspace after another, so queue a [job](jobs.md#jobs-in-a-workspace) for each workspace when the work is long.

An option `{ catchUpMinutes: 5 }` (0 to 60) also runs the occurrences of those minutes that no run reached, oldest first. A task never goes back behind an occurrence that ran.

## One run per time

Several hosts may run `schedule:run` every minute. They agree through the table `scheduled_run` of the application's database, one row per task. Leases run by the database's clock, due times by the host's: a host over a minute ahead of the database runs nothing and fails. `schedule:run` opens one connection of its own for it, beside the pool, so a task that uses the whole pool keeps its claim. With workspaces that is the operations login, see [database roles](database-roles.md).

A task that is still running is not started again. A failed occurrence is not repeated, nor a missed one without `catchUpMinutes`. When a run dies, its claim lapses within 30 seconds, and a later run may start an occurrence it did not finish. A claim the database leaves unanswered for 5 seconds fails its task. So a task can run twice: make its effects safe to repeat, for example keyed by `occurrenceId`. It is unique within one application only: prefix it where applications or environments share an external service. For long work, check `signal` and call `assertOwnership()` before writing.

## Built-in tasks

| Task                                     | Deletes                                                                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `auth-credential-prune`, each 15 minutes | Expired sessions, tokens and passkey challenges.                                                                                        |
| `prune`, daily at 03:17                  | Completed outbox events, failed jobs and Stripe event ids older than `RETENTION_DAYS` (90, at least 7); webhook deliveries a day later. |

An event with an unfinished or failed delivery stays, as does `audit_log`. `bun strata prune` deletes both at once and prints the counts. With workspaces, this needs `OPERATIONS_DATABASE_URL`. `audit-export` runs every minute when `FEATURE_SIEM_EXPORT=true`, see [audit](audit.md).

## What goes wrong

| Message                           | Fix                                                                                                      |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `No scheduled tasks due.`         | Check `schedule:list`.                                                                                   |
| `Scheduled tasks failed: export.` | Read the logged error. The command exits non-zero; other tasks still ran.                                |
| A task never runs                 | No cron entry, or it was added to `src/schedule/` without being called from `src/schedule.ts`.           |
| `This host's clock is ... ahead`  | Synchronise the host's clock.                                                                            |
| `permission denied` in the log    | With workspaces, grant the operations login the table it names, see [database roles](database-roles.md). |
