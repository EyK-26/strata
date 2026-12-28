# Jobs

A job is work that runs after the request. Put each in `src/jobs`; its file registers it.

```sh
bun strata make:job SendWelcome
```

```ts
// src/jobs/SendWelcomeJob.ts
import { defineJob } from '@getstrata/framework/queue';

export default defineJob({
	name: 'send-welcome',
	async handle(payload: { email: string }, { signal }, { mail }) {
		signal.throwIfAborted();
		await mail.send({ to: payload.email, subject: 'Welcome', body: 'Hello.' });
	},
});
```

Dispatch it from anything that has `services`:

```ts fragment
import SendWelcomeJob from '../jobs/SendWelcomeJob.ts';

await services.queue.dispatch(new SendWelcomeJob(), { email: 'ada@example.com' });
```

With `QUEUE_DRIVER=sync`, the default, the job runs inline. With `QUEUE_DRIVER=redis` and `REDIS_URL`, run a worker:

```sh
bun strata queue:work
```

## Dispatch

- The payload is plain JSON. Turn dates into ISO strings.
- Inside a transaction, the job is published after the commit and dropped on rollback. `{ immediate: true }` publishes at once.
- A process that dies between the commit and the publish loses the job. For work that must survive, use a [durable event](events.md#durable-events).
- A job can run more than once. Make its effects safe to repeat, for example with a unique key.

## Options

| Option of `defineJob` | Meaning                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `name`                | Required and stable.                                                                                                                 |
| `maxAttempts`         | Attempts before the job is recorded as failed. Default `QUEUE_MAX_ATTEMPTS`, 3.                                                      |
| `backoffMs`           | Base delay. The wait grows with each attempt. Default `QUEUE_BACKOFF_MS`, 1000.                                                      |
| `timeoutMs`           | Time limit of one attempt. After it `context.signal` aborts, a running query is cancelled and the attempt has failed. Default: none. |
| `priority`            | `high`, `default` or `low`. High jobs run first and can starve low ones.                                                             |
| `middleware`          | `withoutOverlapping(key, leaseMs)`, `rateLimited({ key, maxAttempts, decaySeconds })`. A refused attempt counts and is retried.      |
| `workspaceScope`      | `"database"`, see [below](#jobs-in-a-workspace).                                                                                     |

`handle(payload, context, services)` gets `context.signal` (aborted when the worker loses the job or its time is over), `context.attempt`, `context.jobId` and `context.database`. Pass the signal to your I/O: the next attempt starts only after `handle` has ended.

`withoutOverlapping` and `rateLimited` hold for all workers when `REDIS_URL` is set, whatever `CACHE_DRIVER` is. Without it they hold in one process. Use `withoutOverlapping` to keep two runs of a job apart: when another worker takes over the job of a silent one, the first may still be running it.

```ts
// src/jobs/SyncRatesJob.ts
import { defineJob, rateLimited, withoutOverlapping } from '@getstrata/framework/queue';

export default defineJob({
	name: 'sync-rates',
	maxAttempts: 5,
	middleware: [
		withoutOverlapping(() => 'rates', 30_000),
		rateLimited({ key: 'rates', maxAttempts: 20, decaySeconds: 60 }),
	],
	async handle(_payload: Record<string, never>, _context, { logger }) {
		logger.info('syncing');
	},
});
```

## Jobs in a workspace

With [workspaces](workspaces.md), a job dispatched inside a workspace runs for that workspace. `workspaceScope: "database"` runs each attempt in one transaction of that workspace, given as `context.workspaceDatabase`. Keep it short. Check the user's rights again, because they may have changed:

```ts
// src/jobs/ArchiveProjectJob.ts
import { activeWorkspaceMember } from '@getstrata/framework/auth';
import { defineJob } from '@getstrata/framework/queue';

export default defineJob({
	name: 'projects.archive',
	workspaceScope: 'database',
	async handle(payload: { projectId: number; userId: number }, context) {
		if ((await activeWorkspaceMember()(payload.userId)) !== undefined) return;
		await context.workspaceDatabase!.execute({
			text: 'UPDATE projects SET archived = true WHERE id = $1',
			params: [payload.projectId],
		});
	},
});
```

Without `workspaceScope`, use `context.withWorkspaceDatabase(work)` for a short transaction around the queries only.

## Failed jobs

A job that uses up its attempts is stored in the `failed_job` table. A run whose worker is killed is an attempt too. The schedule [deletes](schedule.md#built-in-tasks) records older than `RETENTION_DAYS`.

| Command                                                            | Does                                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `queue:failed`                                                     | Lists failures. `queue:failed 3` adds the error's first line, masked; it can hold personal data. |
| `queue:retry <id>`, `queue:retry all`                              | Runs it, or all of them, again.                                                                  |
| `queue:flush-failed --force`                                       | Deletes all.                                                                                     |
| `queue:monitor`                                                    | Counts per priority.                                                                             |
| `queue:quarantined`                                                | Lists messages the worker could not read or record.                                              |
| `queue:forget-quarantined <id>`, `queue:flush-quarantined --force` | Deletes them.                                                                                    |
| `queue:recover-quarantined --force`                                | After a database outage, records them as failed jobs.                                            |

The logs show job name, id, attempt, error class and the `failed_job` row's id, never the payload or message. Keep `failed_job` rows private: they can hold personal data.

## Workers

| Setting                                    | Meaning                                                                     |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| `QUEUE_CONCURRENCY`                        | Jobs at once per process, 1 to 256. Default 1. Keep `DB_POOL_MAX` above it. |
| `QUEUE_VISIBILITY_MS`                      | A silent worker's job goes to another after this. Default 60000.            |
| `QUEUE_COMMAND_TIMEOUT_MS`                 | Limit of one Redis call. Default 5000.                                      |
| `QUEUE_METRICS_PORT`, `QUEUE_METRICS_HOST` | Serve [metrics](observability.md).                                          |

Use a Redis without key eviction and monitor failures. A worker waits while Redis restarts or fails over. A full Redis refuses new jobs, but workers still empty it. For shutdown, see [deployment](deployment.md#processes).

## What goes wrong

| Message                                     | Fix                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Queue job payload ...`                     | Send plain JSON values.                                                                |
| `ERR_QUEUE_REDIS_DEADLINE`                  | Redis is unreachable. The job may have been queued: dispatch again only if it is safe. |
| `Unknown job "name".`                       | The worker runs older code. Deploy, then `queue:retry`.                                |
| `Queue job still runs after its time limit` | `handle` ignores `context.signal`.                                                     |
| `Job maxAttempts must be an integer ...`    | A limit in `defineJob` is no whole number in range, such as `Number(undefined)`.       |
| `DATABASE_POST_COMMIT_FAILED`               | The data is saved, the publish failed. Do not repeat the write.                        |
| Jobs stay waiting                           | No `queue:work` process, or another `APP_KEY_PREFIX` or `REDIS_URL`.                   |
