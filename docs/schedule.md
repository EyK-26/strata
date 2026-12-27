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

Times use the time zone of the process (`TZ`). Keep it UTC. In a zone with daylight saving, a fixed time runs once a day, and an interval follows real time.

## Tasks

| Call                                 | Use it for                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `task(when, name, handler)`          | Work for the whole application.                                                             |
| `forEachTenant(when, name, handler)` | Once per active [workspace](workspaces.md), one after another, each in its own transaction. |
| `command(when, name, handler)`       | Work that needs no database session.                                                        |

The handler gets `database` (and `tenant` in `forEachTenant`), `signal`, `occurrenceId`, `scheduledAt` and `assertOwnership()`. Keep names unique and stable.

`forEachTenant` goes on past a workspace whose handler fails: each failure is logged with the workspace id, and the run then counts as failed. Only a lost lease ends the walk early: after `SIGTERM` the running task, walk included, has `SHUTDOWN_TIMEOUT_MS` to end. The walk is one workspace after another, so queue a [job](jobs.md#jobs-in-a-workspace) for each workspace when the work is long.

An option `{ catchUpMinutes: 5 }` (0 to 60, with Redis) also runs occurrences missed in those minutes.

## One run per time

| Setting                                | Meaning                                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `SCHEDULER_COORDINATION=redis`         | The default in production. Needs `REDIS_URL`. Several hosts may run the schedule. |
| `SCHEDULER_COORDINATION=single-runner` | The default elsewhere. Run exactly one scheduler.                                 |

A task that is still running is not started again. A missed or failed occurrence is not repeated. A task can still run twice, after a crash or a Redis failover: make its effects safe to repeat, for example keyed by `occurrenceId`. For long work, check `signal` and call `assertOwnership()` before writing.

## Built-in tasks

`auth-credential-prune` runs every 15 minutes and deletes expired sessions, tokens and passkey challenges. With workspaces, the scheduler host needs `OPERATIONS_DATABASE_URL`. `audit-export` runs every minute when `FEATURE_SIEM_EXPORT=true`, see [audit](audit.md).

## What goes wrong

| Message                             | Fix                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `No scheduled tasks due.`           | Nothing is due this minute. Check `schedule:list`.                                             |
| `Scheduled tasks failed: export.`   | Read the logged error. The command exits non-zero; other tasks still ran.                      |
| A task never runs                   | No cron entry, or it was added to `src/schedule/` without being called from `src/schedule.ts`. |
| `schedule:run` asks for `REDIS_URL` | Set it, or use `single-runner` with one host.                                                  |
