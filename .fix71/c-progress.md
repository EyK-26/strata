# Fix group c: progress (7.1.0)

Branch `fix71/c`. Status per item; red control = the failure seen with the fix reverted.

| Item                                                                                                 | Status      | Commit          |
| ---------------------------------------------------------------------------------------------------- | ----------- | --------------- |
| H6 failure recording of values with no string form; delivery limit                                   | done        | 5d18211e        |
| H7 repeated group signal drains; L27a child stops when its package runner dies                       | done        | 60429e07        |
| H3 email verification and MFA on unless "false"; L21 one production error listing every problem      | done        | e533ceab        |
| L22 service graph errors name services and tokens                                                    | done        | 6daade6b        |
| M18 one queue payload validator; M19 bounded dispatch command timeout; M20 app queue deadline/cancel | done        | 84d1f880        |
| L26 cache keys/tags: lone surrogates refused, one documented limit in every scope                    | done        | e9ff8dc9        |
| L25 defined daylight-saving behaviour; schedule:run prints only claimed tasks, names failed ones     | done        | 84a9aa32 + next |
| M21 failed scheduled occurrence not re-run by peers; explicit retryFailed                            | done        | 84a9aa32 + next |
| L27b clean boot-failure message for start / outbox:work                                              | not started |                 |

## Red controls recorded

- H6: Streams pending entry remained; sync "TypeError: No default value"; outbox "Proxy has already been revoked"; limit test "Expected length: 1 / Received length: 0"; admission "Expected: 0 Received: 1".
- H7/L27a: "Expected: 0 Received: 1"; "Timed out waiting for start to exit." / "...queue:work to exit."
- H3: generated app boot failed with "MFA secrets require KMS_ENCRYPTION_KEYRING." instead of the guard message.
- L21: "Expected substring: Production startup blocked by 7 problems ... Received message: Set KMS_ENCRYPTION_KEYRING ...".
- L22: "Expected substring: SERVICE_GRAPH_MISSING_DEPENDENCY: reports.service needs mail.transport ... Received message: SERVICE_GRAPH_MISSING_DEPENDENCY".
- M18: "Expected promise that rejects / Received promise that resolved"; sync "Expected message: Queue job payload must be a plain object, not an array. Received: Queue envelope requires a job name and payload record."
- M19: test timed out after 5000ms with the deadline disabled.
- L26: scoped limit checks disabled: "Expected promise that rejects / Received promise that resolved"; well-formed check disabled on Redis: raw "ERR user_script:2: ... invalid unicode escape" instead of the validation message.
- M21: runner releasing instead of recording: the peer runner re-ran the failed task and rejected with "business failed".
- L25 CLI: old pre-claim logging printed "Running scheduled task: heartbeat/export" where "No scheduled task started here..." was expected.
- L27b: previous outboxWorker/serveApplication: stderr "[shutdown] Failed stop:outbox:<id>:stop: <source frame> ... Outbox startup/runtime or shutdown failed." and a Bun source frame for start, instead of the message alone.
- L25 DST: Bun-only due check: '30 2 * * *' on the spring-forward day "Expected ['2027-03-14T07:00'] Received []".

## Work in the WIP commit

- `src/core/scheduler/cronMatch.ts`: the scheduler matches cron fields against the process time zone's wall clock itself. Fixed-time tasks (minute and hour fields not starting with `*`) run once when DST skips their time (at the first minute after the jump) and once when DST repeats it (first pass). Interval tasks follow real time. Tests: `tests/unit/schedulerDaylightSaving.test.ts` (New York, Lord Howe 30-minute shift, cross-check against Bun.cron).
- M21: lease script gains `fail` (stores a `failed` record for the occurrence with the completion retention and frees the overlap lease) and `retry` (acquire that may claim a `failed` record). `SchedulerLeaseStore.fail` is new and required; `acquire` takes `{ retryFailed }`. Runner calls `fail` instead of `release` after a handler failure. Single-runner store mirrors this.
- L25 CLI: `SchedulerRunOptions.onTaskStart` hook; `SchedulerRunError` message names the failed tasks.

## Remaining

- L27b.
- Full unit + integration rerun, validate:static, test:tooling, related tests, coverage gate, report.

## Decisions

- Feature flags FEATURE_MFA / FEATURE_EMAIL_VERIFICATION on unless exactly "false" (breaking for apps without MFA and no keyring).
- Production guard also requires DATABASE_URL and a CSRF key; aggregates problems.
- Queue payloads that are not plain JSON data are refused on every driver (breaking).
- Scoped cache limits 4064-byte keys / 992-byte tags in every scope.
- A failed scheduled occurrence is attempted, not retried by peers; explicit `retryFailed` for operator retries (breaking for custom lease stores: `fail` required).
- Cron syntax accepted is Bun's minus oddities such as `+1`.
