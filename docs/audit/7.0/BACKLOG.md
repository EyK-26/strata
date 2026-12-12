# Strata 7: audit backlog reclassified for the target architecture

Date: 2026-12-12. This supersedes the workstream order of CONSOLIDATED.md for every finding
not yet merged; the evidence for each ID is unchanged (CONSOLIDATED.md, `findings/`, `verify/`).

## Target architecture

- PostgreSQL only: SQLite and MySQL are removed.
- Native Bun Redis (`RedisClient`, already in use) with Streams: the Redis Lists transport is removed.
- React SSR is the standard frontend; API-only is the alternative. Eta, HTMX, the legacy SPA and the
  hybrid frontend modes are removed.
- A substantially simplified Laravel-inspired application structure.
- There are no production consumers, so compatibility mechanisms are removed rather than
  maintained.

## Categories

| Category | Meaning | What we keep |
| --- | --- | --- |
| **Fix now** | The defective code survives the architecture in the same role. The defect is a security, data-integrity or availability problem, or a wrong result, so it should not wait for a rewrite. | A regression test that is proven by revert, on PostgreSQL and Streams only |
| **Fix during refactoring** | The code survives in purpose but its shape changes: application model, config ownership, kernel and route builder, generators, packaging. Fixing it in the old shape would be thrown away. | The finding becomes an acceptance criterion of the refactor that owns it |
| **Resolved by planned removal** | The defect exists only in code that is deleted. | Any behavioural requirement that still applies is listed, with the component it applies to |
| **Verify after replacement** | A new implementation replaces the code: the React SSR web layer, the redesigned cache store, the Streams-only quarantine, the new starter presets. | The requirement and the test case to run against the replacement |

Totals: 72 fix now, 99 fix during refactoring, 17 resolved by removal, 7 verify after
replacement. Together these cover the 176 outstanding audit IDs (an alias written `A = B` counts
as two), the external-review items C1-C3, Q1-Q4 and F1-F3, and the open review leftovers L1-L8.
DX-16 is split: its migration messages are fixed now, its other messages during refactoring.

## Assumptions (confirm or correct)

1. **The `sync` queue driver stays** for tests and local development, next to Redis Streams. If it goes,
   DX-09, DX-V02 and QP-03 move to "resolved by removal". `async` is assumed removed.
2. **The in-memory cache and throttle stores stay** for development and tests.
3. **No 6.x stored-format compatibility.** Legacy queue fixtures, pre-7.0 handoffs, verify-old
   windows for cookies and JWTs, and 6.x outbox and `json` cast fixtures are dropped. CLAUDE.md
   item 3 applies again from the first 7.0 release.
4. **RLS remains the PostgreSQL tenancy mechanism.** Column tenancy (SEC-04) is decided in the
   application-structure refactor: either supported by `tenantScoped()` or removed.

## Fix now (72)

Work in these batches. Each batch is one or two PRs and uses the existing cycle. Tests run on
PostgreSQL and Streams only, and dialect branches that are about to be deleted are left alone.

### A. Authentication, authorization and tenant isolation (security)

| ID | Sev | Defect | Fix |
| --- | --- | --- | --- |
| SEC-05 = HTTP-09 | H | Brute-force limits multiply per route, method and tenant; Basic and MFA bypass the login throttle | One credential limiter: normalized account plus IP bucket, shared by every verifier, counting before bcrypt; Basic opt-in |
| SEC-V01 | H | Failed Basic credentials are never limited | Closed by the shared limiter |
| L1 | - | (W2a review) SCIM builds its own throttle and Redis consumer per route | Application store, `scim-throttle` scope |
| L2 | - | (W2a review) the shared Redis throttle client closes on any failed command; in-flight requests answer 503 | Per-command failure isolation |
| L3 | - | (W2) optional pre-authentication IP limiter | The IP bucket of SEC-05 |
| SEC-09 | M | bcrypt runs inside the locked account transaction and holds a pooled connection | No transaction or row lock in login |
| SEC-17 | M | Forgot-password is unthrottled on HTML routes; reset tokens survive a reset | Per-email plus IP throttle; delete outstanding tokens on issue and reset |
| SEC-20 | L | TOTP replay within the window | Store the last accepted step |
| SEC-10 | M | Bearer logout does not revoke the opaque token | Delete the token row |
| DX-02 = SEC-15, DX-V01 | H | The documented ability check denies every user; generated principals carry no abilities | One role-to-ability resolver applied by `AuthManager` to every principal. Where the generated config lives is decided by the refactor |
| SEC-11 | M | Opaque-token abilities are not narrowed to the current role | Same resolver |
| DX-15 | M | `make:policy` grants `view` to everyone, guests included | Deny by default |
| SEC-08 | L | `membershipScope` helpers allow everything without a principal | Delete them |
| SEC-03 | M | Principal ids parsed with `parseInt`; non-numeric principals fall to the guest | `resolveUserId` (`^[1-9]\d*$`), 403 |
| SEC-07, DBR-02, DBR-03, DBR-04 | M | `app_bypass_rls() OR …` lifts isolation for any SQL the runtime role runs, defeats the `tenant_id` index and leaks through session `SET` | Remove the bypass from request-path policies; a separate `BYPASSRLS` login and pool for outbox, scheduler, tenant lookup and commands |
| DBR-14 | M | The RLS scope costs six statements per request | Same PR: skip the read and restore at the outermost scope |
| SEC-13 | M | JWT accepts a future `nbf`/`iat`; there is no `kid` | Reject more than 60 s in the future; `kid` with a list of verify keys |
| SEC-14 | M | OIDC issuers with a trailing slash never verify; `at_hash` is always required | Strip the slash only for discovery; check `at_hash` when it is present |
| SEC-18 | M | SCIM tenant tokens are parsed lossily, and a global token is forced | Split on the first `:`; reject malformed entries at boot; make the global token optional |
| OPS-05 | H | Storage keys are not normalized: `..` escapes the tenant prefix | One key validator in `StorageManager` |
| OPS-06 | H | SMTP has no STARTTLS, so credentials are sent in cleartext | STARTTLS, required by default when TLS is not implicit |

### B. Data integrity: ORM, migrations, database runtime

Better after the database removal (R0 below), so that each fix and test covers PostgreSQL alone.

| ID | Sev | Defect | Fix |
| --- | --- | --- | --- |
| DBO-01, DBO-V02 | H | Undefined filters are dropped: `where({ id: undefined })` matches every row; relation reads on an unsaved parent return the whole table | Throw `TypeError`; a null parent key reads as empty |
| DBO-02 | H | `save()` on a new model drops non-fillable values set with `set()` | Filter in `newRecord`, not in `save()` |
| DBO-04, DBO-24 | H | `belongsToMany.sync()` is not atomic and loses every pivot row when the attach fails; pivot SQL is unquoted | One transaction, delta only, one JOIN-based pivot read |
| DBO-06, DBO-V01 | H | `chunk()` pages by OFFSET with no ORDER BY (skipped 950 of 2,000 rows) | Primary-key order; `chunkById`, `lazy` |
| DBO-08 | M | `firstOrCreate` race recovery fails inside a Postgres transaction | Savepoint; the same recovery in `updateOrCreate` |
| DBO-16 | M | `with('save')` calls the method and writes | Refuse `Model.prototype` names; brand-check the result |
| DBO-18 | M | In-memory state drifts from the database; `associate()` on an unsaved model is a silent no-op | Set the attribute and the loaded relation; throw `RecordNotFoundError` |
| DBO-05 | M | `whereIn` and eager loads fail above 65,535 keys on Postgres | Chunk keys inside the loaders |
| DBO-10 | M | `count()` and `paginate()` are wrong on grouped queries | Subquery count |
| DBO-11 | M | `hasManyThrough` ignores the through model's soft deletes | Carry the column; apply it in all three builders |
| DBO-12 | M | The `json` cast parses stored strings a second time (corrupts values) | Stringify on write; parse text only. No 6.x fixture (assumption 3) |
| DBO-13 | L | The `hashed` cast trusts any `$2b$` or `$argon2` prefix | Full-format check |
| DBR-07, DBR-06 = DX-05 | H | Migrations take no lock and run outside a transaction: double application, half-applied schemas | One transaction per migration holding `pg_advisory_xact_lock`; an explicit opt-out for non-transactional statements |
| DX-V03 | M | `CREATE TABLE IF NOT EXISTS` by default records a migration as applied while the table keeps another shape | Plain `CREATE TABLE` |
| DX-12 | M | `dev`, `start` and test boots migrate implicitly | Opt in with `strata dev --migrate` |
| DBR-18 | L | No large-table safety | `index(…, { concurrently: true })` with the opt-out |
| DBR-19 | L | `migrate:status` hides applied migrations whose files are missing | Status `missing` |
| DBR-22 | L | The runner reads its dialect from ambient context | From its connection (Postgres) |
| DX-16 (migration part) | M | Migration errors do not name the migration | `Migration <name> failed: <cause>` |
| DBR-01 | H | No pool acquisition timeout: exhaustion and nested executions hang | Bounded `reserve()` and `execute`; `DATABASE_POOL_TIMEOUT` |
| DBR-05 = DX-07 | H | Pool fixed at 5; `DB_POOL_*` ignored | Read the pool settings; document transaction-per-request under RLS |
| DX-04 = DBO-22, HTTP-25 | H | Every SQL error reads "Database operation failed." and the cause is dropped; any `code` is reported as a database error | Log the cause chain with SQLSTATE; classify Postgres errors only |
| DBR-09 | M | Transient failures are not classified; the outbox keeps a private copy | One Postgres classifier and `retryTransient` |

### C. Queue, scheduler and outbox on Streams

| ID | Sev | Defect | Fix |
| --- | --- | --- | --- |
| QP-01 | H | Messages are redelivered forever when a factory throws, `jobId` is blank or the payload is deeply nested | Admission applies execution's checks; failure quarantines; a throwing factory records the job (Streams worker only) |
| QP-02 | M | Streams records cancelled or expired jobs before verifying the handoff | Verify first, quarantine on failure |
| Q1 | - | (external review) Streams cancellation and expiry act before handoff verification | Same admission matrix as QP-02 |
| Q2 | - | (external review) Quarantine is inferred from `instanceof QueueHandoffError` on handler errors | Typed admission outcome |
| QP-04 | M | One failing scheduled task skips every later task in the tick | Catch per task; `AggregateError` at the end; same in `inProcessCron` |
| OB-01 | H | Every outbox failure is stored as `listener_failed` and the error is discarded | Reason code and a bounded message |
| OB-02 | H | Permanent causes are retried until `max_attempts`; an old worker burns a new listener's attempts | Fail permanent causes at once; claim only registered listeners |
| OB-03 | M | `replay` succeeds when nothing changed | `Promise<boolean>` |
| DBR-V02 | M | One transient error during an idle claim ends `outbox:work` | Classify (DBR-09), back off, continue |

### D. Runtime, operations and tooling safety

| ID | Sev | Defect | Fix |
| --- | --- | --- | --- |
| OPS-02 = PERF-01 | C | The resource journal is superlinear in concurrent executions (`createMany(10000)` never finishes) | Index by group plus reverse dependencies (prototyped: flat 30-50 µs up to 8,000 in flight) |
| OPS-03 | H | Failed per-execution resources accumulate | Drop the record on release failure |
| OPS-07 | H | One client disconnect during drain fails shutdown and loses the trace flush | Tolerate per-connection errors |
| F1 | - | (external review) Fixture scripts overwrite `APP_ENV`, ignore the skip flag and match the test-database name anywhere in the URL, so they can reset the wrong Postgres database | Check the database name only; respect the skip flag; hostile-environment tooling test |

## Fix during refactoring (99)

Each group names the refactor that owns it. The finding's test case is an acceptance criterion of
that refactor.

### R1. Application model, configuration ownership, generators

OPS-11 (shutdown budget wiring), OPS-19 (one discovery contract), OPS-20 (process-global
state), OPS-22 and TOOL-17 (dead or drifted APIs), DX-19 (public surface), DBO-23 and DX-14 (one
inflector for CLI and ORM), DX-11 (typed `context.services.queue`), DX-03 (policy registration,
no silent 403), SEC-16 and SEC-25 (guard dispatch by scheme, one rank table), DBO-03
(`transformQuery`: apply to every write or remove), SEC-04 (column tenancy: `tenantScoped()` or
removed), DX-16 (unregistered model and job, route path, database role), F3 (helpers reading `process.env`;
the #471 ratchet holds the count until then), Q3 (quarantine CLI reads raw `process.env`),
L4 (pepper injected into the auth composition instead of read from the environment), L5
(`createConfigProvider` resolves cache and queue settings again), L6 (`THROTTLE_MAX_BUCKETS`),
L7 (generator writes random per-project secrets into `.env`).

### R2. Kernel and one route builder

HTTP-19 (god-class kernel), HTTP-20 (one route-building path), HTTP-12 (callable routes: all
methods, 405 with `Allow`), HTTP-13 (per-route body limits), HTTP-14 (request deadline that
answers 503/504), HTTP-17 (one form parser; no 500 on a stray `%`), HTTP-18 = DX-13 (typed and
coerced validation, 422), HTTP-06 (OpenAPI from the effective route policy), DX-08 (one
controller style), HTTP-21 (no product paths in core; exemptions as route metadata), HTTP-23 =
PERF-14 (mint CSRF on demand, rolling refresh; none on cookieless API responses), HTTP-05 =
PERF-07 (route compilation once, linear), HTTP-16 = PERF-02 (per-request overhead; keep two
executions per request, see CONSOLIDATED.md W13), L8 (`AnyRouteFunction` type).

### R3. Queue on Streams

DX-09, DX-V02 (sync dispatch means admitted: no rethrow and no backoff sleep in the request;
assumption 1), QP-03 (sync `queue:retry` updates the original row), PERF-13 (bounded worker
concurrency), OPS-13 (optional `traceparent` on stream messages and outbox rows, no legacy
fixture), OB-04 (`outbox:failed` and `outbox:replay` commands).

### R4. Cache store redesign

OPS-04 = PERF-04 (per-entry keys with TTLs, generation counters; no 100-entry ceiling, reads
are not writes), PERF-03 (O(1) tag flush, invalidations coalesced per execution). If the redesign
is more than one release away, raise the default entry limit now as a one-line interim.

### R5. Data layer

DBO-09 (one execution per outermost ORM call), DBO-07 = PERF-08 (clone once; a lighter
attribute store), PERF-09 and DBO-20 (`insertMany`, query `update` and `delete`, `increment`,
`refresh`, `is`), DBO-14 (`hasOne` through the limited window), DBO-15 (paginate input), DBO-17
(observer gaps, with the single event system), DBO-25 (cursor field, full-text `config`), DBR-10
(`transaction({ isolation, readOnly })`), DBR-15 (pool saturation metrics), DBR-08 and DBR-16
(timeouts, PgBouncer and replicas documented for Postgres), DBR-20 (raw transaction-control
statements rejected; lost COMMIT reported as rolled back).

### R6. Keys, cookies and the auth lifecycle

SEC-12 (HKDF purpose keys), SEC-23 (`__Host-` cookie namer, encrypted PKCE verifier), SEC-19
(v2 keyring; no online re-encryption needed before release), SEC-21 (SAML retention), SEC-22
(`AuthEvents` through the structured logger), SEC-24 (delete `signedUrl()`), DX-17 (auth table
indexes and a scheduled prune in the new starter schema). With no consumers, none of these needs a verify-old
window.

### R7. Operations and services

OPS-10 and HTTP-24 (probe deadline, shared Redis client, readiness fails before stop), OPS-12
and PERF-10 (structured, correlated, buffered logging; `LOG_LEVEL`), OPS-21 (second signal
forces exit; trimmed schedule), OPS-16 (one job per notification channel), OPS-17 and
RUNTIME-OPS-V01 (audit writer, generated table, batch loop, bulk ack), OPS-18 (storage `signal`,
`exists`, `temporaryUrl`), PERF-11 (OpenTelemetry loaded only when tracing is configured).

### R8. Packaging and contributor tooling

TOOL-02 = PERF-12 (one code-splitting build), TOOL-04 (subpath shims with their own names),
TOOL-13 (layer map instead of the allowlist), TOOL-14, TOOL-15, TOOL-07 (CI split, build once;
shorter once the MySQL and SQLite matrix is gone), TOOL-09 (CLI coverage and cast gates, after
the CLI shrinks), TOOL-10 (reset the fixture once per worker), TOOL-11 (unused scripts), TOOL-16
(port race, real sleeps), TOOL-18 (service-dependent "unit" tests move to integration), RP-03
(lower the cast ratchet as code is removed).

### R9. Developer experience and docs (written for the new structure)

DX-10 (`createTestApp()`, in-process `request()`), DX-18, DBO-21 (ORM docs, including the
undefined-filter rule), TOOL-08, DX-20, DX-21, DX-22.

## Resolved by planned removal (17)

| ID | Removed with | Requirement that still applies |
| --- | --- | --- |
| DBR-V01, DBR-21 | SQLite | A dispatch or new execution inside a transaction must not hang: Postgres is covered by DBR-01's acquisition timeout, and the sync driver by R3 |
| DBR-17 | SQLite, MySQL | A failed cleanup discards the connection, not the pool: confirm for the Postgres pool in DBR-01's tests |
| DBR-23 | SQLite, MySQL | Metrics observation never spawns a process |
| DX-06 | SQLite (already rejected in #470) | The database URL must be `postgres://` with a complete host and database |
| DBR-11 | MySQL | Per-connection initialization runs once per physical connection (applies to Postgres session setup) |
| DBR-25 | MySQL | Timestamps keep millisecond precision: check the Postgres column types once |
| TOOL-06, TOOL-12 | MySQL | Tests whose services are missing skip with a reason |
| QP-05 | Redis Lists | Every failed row can be replayed through Streams |
| QQ-01 | Redis Lists | The Streams quarantine `forget` is atomic |
| QQ-02 | Compatibility (no 6.x formats) | Legacy fixtures start with the first 7.0 release |
| HTTP-15 | Eta | React SSR does not re-read or recompile on each production request |
| DBR-12 | Legacy database stack (decision 5) | A query never runs in another database's transaction |
| DBR-13 | Second and third drivers | One `execute` result shape; `run()` for affected rows if still wanted |
| DBO-19 | Non-canonical model forms, extra event systems (decision 5) | The class form's tests pin the behaviour |
| OPS-15 | Second application model (decision 5) | The kept model's container, provider and config contracts |

Code removed with the same PRs, without audit IDs: list workers and list quarantine, the
`QUEUE_REDIS_TRANSPORT` switch, acceptance of pre-7.0 signed handoffs, the 6.x legacy queue
fixtures, the `server-htmx`, `spa-react` and `hybrid` modes, `frontendModeEnvSchema`'s extra
values, `sqlite:` URL handling and the `DB_CONNECTION` alias.

## Verify after replacement (7)

| ID | Replacement | Requirement and test to carry |
| --- | --- | --- |
| HTTP-02 | React SSR web routes | State-changing web routes are protected against CSRF by default; opting out is declared in route metadata. Carry the "unwrapped web POST is rejected" case |
| HTTP-22 | SSR asset serving | Static assets get the response policy headers, a request id and validators |
| C1 | Redesigned cache store (R4), in-memory driver | A tag added after an invalidation does not join a fill that started before it |
| C2 | Redesigned cache store, Redis driver | Put and flush at 15/16/17/32/33 tags behave as documented; a scoped global flush does not double the tags |
| C3 | Redesigned cache store, Redis driver | A bypass loader gets the signal, deadline, close and capacity: one `runLoader()` |
| Q4 | Streams-only quarantine | Flush validates every key's type before deleting any |
| F2 | New starter presets (React SSR, API-only) | Each preset boots in production from its documented environment; API-only needs no `SESSION_SECRET` |

## Recommended order

1. Land #470 and #471. CI is running on 1614aa51 and 8cb1a3ec. After #470 merges, rebase #471
   and set the ambient limit to the recount (82 expected).
2. **R0: removal PRs before batch B.** First the database dialects (SQLite, MySQL), then Redis Lists
   with the compatibility code, then Eta, HTMX, the legacy SPA and the hybrid modes. Batch B then
   needs only `pg_advisory_xact_lock`, one SQL dialect and one test target, and CI gets
   shorter. Removal PRs need the pinned tests of the surviving path to stay green, plus an
   UPGRADING entry.
3. Fix now: A (security) can run in parallel with R0; B after the database removal; C after the Lists removal; D any
   time (F1 first, since it guards the test database).
4. The refactors R1-R9, each carrying its findings as acceptance criteria. Then the
   verification of the seven replacement items.
