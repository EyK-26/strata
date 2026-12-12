# Strata 7.0: consolidated audit list and plan

Status: approved on 2026-12-11, including the six decisions below. 202 finding IDs from 10 audits (8 area audits, 2 earlier focused
audits), each checked by an independent verifier. None was refuted. The performance findings were
verified at full scale (12 confirmed, 2 partly).

Severity is the verified one. C = critical, H = high, M = medium, L = low. An ID written
`A = B` names one defect reported twice; the first ID owns it. Evidence for every ID is in the
audit folder: the report in `findings/<area>.md`, the verdict and fix correction in
`verify/<area>.md`, the proof scripts under `<area>/` and `verify-<area>/`.

## How each workstream is delivered

1. Pin current invariants with tests before changing code (CLAUDE.md item 5).
2. Write the regression test first and prove it: it fails with the fix reverted (item 8).
3. Follow every new failure to its end state on every transport (item 1); list the stored
   formats touched and prove data written by 6.x still works (item 3).
4. Keep the fix to the simplest SOLID shape the verifier agreed on (the "Fix" notes below
   already include the verifiers' corrections).
5. Run the local CI mirror: `validate:static`, `test:tooling`, `verify:framework`,
   `verify:bootstrap`, full isolated suite with coverage gate.
6. Independent review: a fresh reviewer gets the diff and the finding IDs, not my
   conclusions. Fix what it confirms, then open the PR.
7. Every breaking change goes into `docs/UPGRADING.md` under 7.0.

One PR per workstream; the large ones are split where marked.

## Summary

| # | Workstream | Phase | Top severity | IDs | Effort | Breaking |
|---|---|---|---|---|---|---|
| W0 | Small independent fixes | 1 | H | 9 | S | no |
| W1 | Production mode, secrets and configuration | 1 | H | 12 | M | yes |
| W2 | Request throttling | 1 | H | 7 | M | yes |
| W3 | Credential limiter and login | 1 | H | 7 | M | yes |
| W4 | Authorization: abilities and policies | 1 | H | 9 | M | yes |
| W5 | Tenant isolation | 1 | M | 8 | M | yes (deploy) |
| W6 | ORM: fail-open and data-loss defects | 1 | H | 10 | M | yes |
| W7 | Migrations | 1 | H | 8 | M | yes |
| W8 | Database runtime | 1 | H | 18 | M | some |
| W9 | Queue and scheduler | 1 | H | 10 | M | yes |
| W10 | Outbox | 1 | H | 5 | M | small |
| W11 | HTTP correctness | 1 | M | 8 | M | some |
| W12 | Tokens, cookies and keys | 2 | M | 10 | M | yes |
| W13 | Request-path performance | 2 | H | 9 | M-L | no |
| W14 | Cache | 2 | H | 3 | L | stored |
| W15 | ORM correctness and performance | 2 | M | 13 | M | some |
| W16 | Operations | 2 | M | 8 | M | no |
| W17 | Services | 2 | M | 6 | M | no |
| W18 | Kernel and route API | 3 | M | 7 | L | yes |
| W19 | One application model, smaller surface | 3 | M | 11 | L | yes |
| W20 | Packaging | 3 | M | 7 | L | no |
| W21 | Developer experience and docs | 3 | M | 7 | M | no |
| W22 | Contributor tooling and CI | 3 | M | 10 | M | no |

Phase 1 closes every verified high-severity correctness and security defect. Phase 2 removes
the performance cliffs that block large applications. Phase 3 simplifies the code and the
public API; doing it last means Phase 1 and 2 tests pin the behaviour it must keep.

## Decisions (approved)

1. **Bypass role for RLS (W5).** The verified fix needs a second database login with
   `BYPASSRLS` on its own pool (for example `DATABASE_ADMIN_URL`), used by the outbox,
   scheduler, tenant lookup and commands. Deployments must provision it.
2. **Sync queue contract (W9).** `dispatch` means "admitted" on every driver: the sync
   driver records a failing job and no longer turns a committed request into a 500, and it
   stops sleeping through retry backoff inside the request.
3. **No implicit migrations (W7).** `dev`, `start` and test boots stop migrating;
   `strata dev --migrate` opts in.
4. **Basic auth opt-in (W3).** Basic auth on token and JWT apps becomes opt-in; MFA over
   Basic stops working once TOTP replay is blocked.
5. **Canonical forms (W18, W19).** One model declaration (the class form), one application
   model, one database stack, one route builder. Everything else is removed in 7.0.
6. **Scope of 7.0.** Recommendation: all breaking items (W1-W12, W18, W19) ship in 7.0; the
   non-breaking performance, operations and tooling items may land in 7.x if 7.0 needs to
   ship sooner.

---

## Phase 1: fail-closed correctness and security

### W0. Small independent fixes (S, not breaking)

- DX-01 (H): docs and generator say `bunx strata`, which runs an unrelated npm package before
  install. Fix: `bun strata` / `bun run strata` everywhere; add a `strata` package script.
- TOOL-05 (M), TOOL-01 (M) = RP-02 (M): non-isolated test commands fail (mock leaks; tinker
  test leaves `process.exitCode = 1`). Fix: restore the exit code; `--isolate` on every test
  script.
- RP-01 (L): `dump.rdb` not ignored. Fix: add it to `.gitignore`.
- TOOL-03 (L): one relative import puts a dead second ORM copy (72.6 KB) into the root
  bundle. Fix: use the package import.
- OB-05 (L), DBR-24 (L): `work({pollMs: 0})` and `policy.run` throw synchronously. Fix: move
  the check inside the try.
- HTTP-07 (M): an empty `X-Request-Id` turns every kernel route into a 500. Fix: accept only
  a bounded token, otherwise generate one.

### W1. Production mode, secrets and configuration (M, breaking)

One production predicate, decided once, that fails closed.

- SEC-01 (H): an unset `APP_ENV` runs production as development: the production guard,
  Secure cookies, SSRF hardening and metrics protection are all off. Fix: empty `APP_ENV`
  means production unless `NODE_ENV` is `test` or `development`; delete the name-derived
  secret fallback; add `APP_ENV` to the deploy checklist.
- HTTP-03 (M): generated images run Bun in development mode (dev error page in production)
  and the error boundary is the innermost layer. Fix: derive `development` from the SEC-01
  predicate; add an outermost last-resort boundary (Bun `error` handler plus a catch in
  `wrapRouteHandler`). Folds in HTTP-V01 (L): errors escaping the kernel are not logged, and
  DX-23 (L): a handler returning a non-Response gives an empty 200 (assert once, 500 naming
  the route).
- HTTP-08 (M), HTTP-V02 (L): login throttles use local defaults when production is set only
  through `NODE_ENV`, while dev and test get production limits. Fix: read the SEC-01
  predicate; delete the injected `APP_ENV: 'local'`.
- SEC-02 (H): password reset, email verification and MFA crash in production cookie and
  JWT-only apps because `TOKEN_HASH_PEPPER` is only required when API tokens are on. Fix:
  require it whenever accounts exist; inject it into the auth composition instead of reading
  `process.env`; emit it in `.env.example`.
- SEC-06 (M): the guard accepts weak, published or reused keys. Fix: `strata new` writes
  random per-project secrets into `.env`; minimum 32 bytes per HMAC key; deny the example KMS
  key; require `JWT_SECRET` when JWT is on.
- OPS-09 (M): the guard accepts `log` mail in production. Fix: reject unset or `log`
  `MAIL_DRIVER` when a mail-sending feature is on; warn (not reject) for array cache and sync
  queue.
- OPS-14 (M): about 130 variables read ad hoc in 40 files with silent fallbacks. Fix: one
  validated config built before side effects; errors name the variable and allowed values.
  Folds in DX-16 (M): common-mistake errors lack the name or value, and DX-06 (M): a SQLite
  app given a Postgres URL silently writes to a file named after the URL (reject a scheme
  that does not match the driver; drop `DB_CONNECTION` from `.env.example`).

Breaking: unset `APP_ENV` now means production; missing pepper, weak keys and `log` mail fail
boot; silent config fallbacks become errors.

### W2. Request throttling (M, breaking)

The shared limiter that W3 builds on.

- HTTP-01 (H) = PERF-06: every wrapped route builds its own throttle (one Redis connection
  per route) and scaffolded routes count each request twice. Fix: one throttle per
  application across all four kernels, one shared Redis client, applied once.
- HTTP-04 (M): throttling runs after authentication and both persistence invocations, so a
  429 still costs a tenant transaction. Fix: run the per-user throttle between the metadata
  and business invocations; optional pre-auth IP limiter.
- OPS-08 (M) = HTTP-10 = PERF-05 (M): the in-memory throttle returns 503 to every new client
  once 10,000 identities are tracked; each IPv6 address is its own bucket. Fix: aggregate
  IPv6 to /64, add a shared overflow bucket with its own limit (never evict live buckets,
  which would reset a victim's lockout); expose `maxBuckets`.
- HTTP-11 (M): client IP trust has no trusted-proxy list or hop count. Fix: one proxy-trust
  policy (trusted CIDRs plus hop count) shared by throttle, logging and tenancy.

Breaking: `TRUST_FORWARDED_FOR` users must configure trusted proxies. Stored: none (memory
only); Redis throttle keys keep their layout here.

### W3. Credential limiter and login (M, breaking)

- From the W2a review: SCIM routes still build their own throttle and Redis consumer per
  route (`createScimThrottleMiddleware`, 7 call sites in the starter's renderScim). Move
  them onto the application store under a `scim-throttle` scope, without overflow.
- From the W2a review (nit): the shared Redis throttle client closes on any failed command,
  so every command in flight with it answers 503. Consider per-command failure isolation.

- SEC-05 (H) = HTTP-09: brute-force limits multiply per route, method and tenant; Basic auth
  and MFA bypass the login throttle. Fix: one credential limiter keyed by normalized account
  plus a separate IP bucket, shared by every verifier (login routes, token route, MFA
  challenge, Basic), counting failures before bcrypt. Basic becomes opt-in for token and JWT
  apps.
- SEC-V01 (H): failed Basic-auth credentials are never rate limited (unlimited password and
  TOTP guessing). Closed by the shared limiter.
- SEC-09 (H): bcrypt runs inside the locked account transaction (on SQLite inside the global
  write lock), which with a 5-connection pool and no acquisition timeout stalls the app.
  Fix: no transaction or row lock in login; recovery codes already use compare-and-set;
  request-time `auth_version` checks cover the rest.
- SEC-17 (M): forgot-password is unthrottled on HTML routes and outstanding reset tokens
  survive a reset. Fix: per-email plus IP throttle on forgot-password and verification
  resend; delete unconsumed tokens of that purpose on issue and on reset.
- SEC-20 (L): TOTP codes can be replayed within the window. Fix: store the last accepted
  step.
- SEC-10 (M): bearer logout does not revoke the opaque token. Fix: logout deletes the token
  row; document stateless JWT logout.

Breaking: Basic auth opt-in; MFA over Basic stops working. Stored: the Redis login throttle
key layout changes (counters reset at deploy; the window is at most 15 minutes).

### W4. Authorization: abilities and policies (M, breaking)

- DX-02 (H) = SEC-15, with DX-V01 (M) and SEC-11 (M): the documented ability check denies
  every user; generated cookie-session, bearer and JWT principals carry no abilities, the
  role catalog is dead code, and opaque-token abilities are not narrowed to the current
  role. Fix: one role-to-ability resolver, generated in `src/config`, applied by
  `AuthManager` to every principal (session, opaque, JWT, Basic) at request time, with admin
  `*` from the catalog.
- DX-03 (M): application policies have no registration point; a missing policy is a silent
  403. Fix: `defineApp({ policies })` generated in `src/policies/register.ts`, a typed
  resource key, a development warning for an unknown resource.
- DX-15 (L): `make:policy` grants `view` to everyone, including guests. Fix: generate deny by
  default.
- SEC-16 (M): guard dispatch uses magic names and `instanceof`. Fix: guards declare
  `schemes`; the manager dispatches by scheme in registration order.
- SEC-08 (L), SEC-25 (L): fail-open `membershipScope` helpers and duplicated authorization
  shims. Fix: delete them; one rank table; a dedicated platform-admin claim.

Breaking: removed helpers and the `auth/membershipService` and `auth/membershipMiddleware`
subpaths.

### W5. Tenant isolation (M, breaking for deployments)

- SEC-07 (M), DBR-02 (M), DBR-03 (M, design gap), DBR-04 (M): the RLS policy's
  `app_bypass_rls() OR ...` lets any SQL the runtime role runs lift isolation, defeats the
  `tenant_id` index (a full scan per tenant query), is handed to every job and command, and a
  session-level `SET` on a pooled connection leaks the bypass. Fix: remove
  `app_bypass_rls()` from request-path policies; run bypass work (outbox, scheduler, tenant
  lookup, commands) on a separate `BYPASSRLS` login with its own pool; bind leftover
  settings to `now()` rather than `pg_current_xact_id()`.
- DBR-14 (L): the RLS scope costs six statements per request. Fix: skip the read and restore
  at the outermost scope.
- SEC-04 (M, design gap): column tenancy has no enforcement. Fix: `tenantScoped()` on the
  existing `scopes` option plus `tenant_id` fill on create, used by `make:module` in column
  mode and by the docs.
- SEC-03 (M): tenant resolution parses principal ids with `parseInt`; non-numeric principals
  fall to the guest. Fix: use `resolveUserId` (tightened to `^[1-9]\d*$`) and answer 403.
- DBO-03 (M): the repository `transformQuery` hook (the only global scope) is skipped by
  by-id and conditional writes. Fix: apply it to every write, or remove it from the public
  types and document `scopes`.

Breaking: new deployment setting for the bypass login. Stored: RLS policy DDL changes; a
generated migration replaces the policies of existing apps.

### W6. ORM: fail-open and data-loss defects (M, breaking)

- DBO-01 (H) with DBO-V02 (H): an `undefined` filter value is dropped, so `find(undefined)`
  returns the first row, `where({ id: undefined })` matches every row, and relation reads on
  an unsaved parent return the whole related table. Fix: throw a `TypeError` on an undefined
  value or an operator object that yields no clause; relation reads with a null parent key
  return empty, 0 or null. A unit test pins the old skip and changes.
- DBO-02 (H): `save()` on a new model drops attributes that are not fillable, including
  values set with `set()`. Fix: filter in `newRecord` first, then stop filtering in `save()`
  (the other order opens a mass-assignment hole).
- DBO-04 (H) with DBO-24 (L): `belongsToMany.sync()` is not atomic and loses every pivot row
  when the attach fails. Fix: one transaction, diff ids, attach and detach only the delta;
  one JOIN-based pivot read replaces the three unquoted SQL copies.
- DBO-06 (H) with DBO-V01 (H): no safe batch processing on `ModelQuery`; the default
  `chunk()` pages by OFFSET with no ORDER BY and skipped 950 of 2,000 rows. Fix: default to
  primary-key order; add `chunkById` and `lazy` to `ModelQuery`.
- DBO-08 (M): `firstOrCreate` race recovery fails inside a Postgres transaction;
  `updateOrCreate` has none. Fix: the insert runs in a nested transaction (savepoint); the
  same catch and re-read in `updateOrCreate`.
- DBO-16 (M): `with()`, `has()` and `withCount()` call any method named by the string
  (`with('save')` writes). Fix: refuse names on `Model.prototype` and brand-check the result.
- DBO-18 (M): in-memory state drifts from the database (`associate`, `delete`,
  `forceDelete`, `withTrashed` writes); `associate()` on an unsaved model is a silent no-op.
  Fix: `associate`/`dissociate` set the attribute and loaded relation, `save()` writes;
  throw `RecordNotFoundError`.

Breaking: undefined filters throw; `associate` no longer returns a write promise.

### W7. Migrations (M, breaking)

- DBR-07 (H), DBR-06 (M) = DX-05 (H): migrations take no lock and use no transaction, even on
  Postgres; concurrent deploy runners apply them twice and a failure leaves a half-applied
  schema. Fix: one transaction per migration holding `pg_advisory_xact_lock` (Postgres,
  SQLite transaction), `GET_LOCK` on MySQL, with an explicit opt-out for statements that
  cannot run in a transaction. The existing `advisoryLock` option is not enough
  (`withMigrationDatabase` opens a new pooled client).
- DX-V03 (M): `schema.create` always emits `CREATE TABLE IF NOT EXISTS`, so a migration is
  recorded as applied while the table keeps another shape. Fix: plain `CREATE TABLE`;
  `IF NOT EXISTS` only on request.
- DX-12 (M): `dev`, `start` (non-production) and test boots apply pending migrations
  implicitly. Fix: never by default; `strata dev --migrate`; the test helper migrates
  explicitly.
- DBR-18 (L, design gap): no large-table safety. Fix: `index(..., { concurrently: true })`
  with the opt-out above; document lock and statement timeouts as URL parameters.
- DBR-19 (L): `migrate:status` hides applied migrations whose files are missing. Fix: status
  `'missing'`.
- DBR-22 (L): the runner reads its dialect from ambient async context. Fix: take it from its
  connection.
- DX-16 (migration part): wrap errors as `Migration <name> failed: <cause>`.

Breaking: no implicit migrations; `IF NOT EXISTS` no longer default; custom runners.

### W8. Database runtime (M, some breaking)

- DBR-01 (H): no pool acquisition timeout; exhaustion and nested executions hang forever.
  Fix: `AbortSignal.any([executionSignal, AbortSignal.timeout(acquireTimeoutMs)])` on
  `reserve()`, and plain `execute` goes through the same bound; `DATABASE_POOL_TIMEOUT`.
- DBR-05 (H) = DX-07 (H): the Postgres pool is fixed at 5 and `DB_POOL_*` is ignored; each
  RLS request pins a connection for the whole handler. Fix: read the four pool variables in
  `resolveDatabaseOptions`; document transaction-per-request under RLS.
- DX-04 (H) = DBO-22, with HTTP-25 (L): every SQL error reads "Database operation failed."
  and the cause is dropped from logs; any error with a `code` is reported as a database
  failure. Fix: log the cause chain (name, SQLSTATE, message) everywhere, details in the body
  only with `APP_DEBUG` outside production; classify native database errors by driver.
- DBR-V01 (H) with DBR-21 (L): SQLite (the starter default) plus the sync queue: a dispatch
  or any new execution inside a transaction hangs the whole process. Fix: reject a nested
  execution on the held SQLite handle with a clear error (and the W9 sync contract defers
  dispatch to after commit).
- DBR-09 (M): transient failures are not classified; no retry helper; the outbox has a
  private copy. Fix: one shared classifier and `retryTransient`; the outbox reuses it.
- DBR-10 (M): no isolation-level or read-only option; under RLS it cannot be set. Fix:
  `transaction({ isolation, readOnly })`.
- DBR-11 (M): MySQL pays three round trips per query. Fix: initialize each physical
  connection once (`WeakSet` in `acquire`).
- DBR-15 (M): pool saturation is invisible. Fix: count in-flight, waiting and wait time in
  the `RawPool` wrapper; export as metrics.
- DBR-08 (L), DBR-16 (L): timeouts, PgBouncer (`?prepare=false`), MySQL options and replicas
  already work through URL parameters and named connections but are undocumented. Fix:
  document; automatic read/write routing stays a design gap.
- DBR-17 (L): one failed cleanup disables the MySQL pool or SQLite handle until restart.
  Fix: discard the poisoned connection instead of the pool.
- DBR-20 (L): connection loss before COMMIT is "unknown". Fix: reject raw
  transaction-control statements in `tx.execute`, then report it as rolled back.
- DBR-23 (L): SQLite/MySQL metrics spawn a Bun process per observation. Fix: a long-lived
  terminable `Worker` for SQLite; a pool connection with `max_execution_time` for MySQL.
- DBR-25 (L): MySQL timestamps truncate to seconds; deprecated `VALUES()`. Fix:
  `DATETIME(3)` columns and the row-alias upsert.

Breaking: none for apps except the MySQL column change. Stored: MySQL `DATETIME(3)` needs a
generated migration for existing apps.

### W9. Queue and scheduler (M, breaking)

- QP-01 (H): messages redelivered forever on both Redis workers when a job constructor or
  factory throws, `jobId` is blank, or the payload is nested about 20,000 deep. Fix:
  admission applies execution's checks (trimmed `jobId`, snapshot inside
  `admitQueueMessage`); a failure there quarantines, a throwing factory records the job as
  failed.
- QP-02 (M): the Streams worker records a cancelled or expired job before verifying its
  handoff, so untrusted messages reach `failed_job`. Fix: verify first, quarantine on
  failure.
- QP-03 (M): `queue:retry` under the sync driver duplicates failed rows. Fix: an inline
  replay updates the original row instead of recording a new one (never delete before the
  run).
- QP-04 (M): one failing scheduled task skips every later task in that tick, with any
  coordination. Fix: catch per task, continue, raise an `AggregateError` at the end; catch in
  `inProcessCron`.
- QP-05 (M): failed rows from list workers carry bare UUID job ids that Streams replay
  rejects, contrary to QUEUES.md. Fix: Streams replay accepts a bare UUID as a legacy
  logical id.
- QQ-01 (L): `forget` on a list quarantine can miss an entry under concurrent removal. Fix:
  find and remove in one Lua script.
- DX-09 (M) with DX-V02 (M): with the default sync queue a failing job turns a committed
  request into a 500, after sleeping through its retry backoff (about 3 s). Fix: one
  contract, `dispatch` means admitted; the sync driver records failures and never sleeps.
- DX-11 (M): dispatching from a controller needs a container token. Fix: a typed
  `context.services.queue`; an after-commit dispatcher if dispatch should wait for commit.
- PERF-13 (M, design gap; Phase 2): workers process one job at a time. Fix: a bounded
  `concurrency` option per worker.

Breaking: sync dispatch no longer rethrows. Stored: Redis queue messages and `failed_job`
rows are read as today; add a 6.0 fixture with `scripts/capture-legacy-queue-messages.ts`
(none exists after 5.0) and the quarantine fixture from QQ-02.

### W10. Outbox (M, small breaking)

- OB-01 (H): every failure is stored as `listener_failed` and the error is discarded. Fix:
  store a reason code (unregistered listener, corrupt payload, tenant missing, listener
  threw) and a bounded error message.
- OB-02 (H): permanent causes are retried until `max_attempts`, and an old worker in a
  rolling deploy burns a new listener's attempts. Fix: fail corrupt payload and missing
  tenant at once; claim only `listener_name IN (registered)`; rely on the pending-age metric
  for unclaimed rows.
- OB-03 (M): `replay` succeeds when nothing changed. Fix: return `Promise<boolean>`.
- OB-04 (M): no way to list failed deliveries. Fix: `outbox:failed` and `outbox:replay`
  commands over a listing API.
- DBR-V02 (M): one transient error during an idle claim ends `outbox:work`. Fix: classify
  with the W8 helper, back off and continue.
- OB-05: in W0.

Breaking: `replay` returns a boolean. Stored: outbox rows gain reason codes; rows written by
6.x (`listener_failed`, no message) must still list and replay.

### W11. HTTP correctness (M, some breaking)

- HTTP-02 (M): web module routes get no CSRF protection unless each handler picks a
  `wrapWeb*` wrapper. Fix: CSRF at module level for web routes, applied once (needs W2's
  apply-once mechanism); declared opt-out through route metadata.
- HTTP-21 (L): product paths and headers hardcoded in core (CSRF path exemptions). Fix: the
  route-metadata exemption above; API prefix from config.
- HTTP-23 (L) = PERF-14: a CSRF cookie is minted on every anonymous GET and every cookieless
  API response; tokens expire an hour after issue with no rolling refresh. Fix: mint on
  demand; refresh near expiry.
- HTTP-12 (L): callable routes claim every method but only route GET. Fix: route all
  methods; 405 with `Allow`.
- HTTP-13 (M): body limits are global only; the upload default is unreachable; invalid limits
  are silent. Fix: per-route limits with the transport ceiling at the largest declared one.
- HTTP-14 (M): no request deadline; requests longer than Bun's 10 s idle timeout are reset
  without a response. Fix: a request deadline that answers 503/504; document
  `server.timeout(request, seconds)` for long exports and SSE.
- HTTP-22 (L): static assets bypass the response policy. Fix: one static handler with
  headers, request id and validators.
- HTTP-03, HTTP-V01, DX-23: in W1. HTTP-07: in W0.

Breaking: path-based CSRF exemptions.

---

## Phase 2: performance at scale

### W12. Tokens, cookies and keys (M, breaking)

Phase 2 because nothing here is high, but it changes stored formats, so it ships in 7.0.

- SEC-12 (M): one secret feeds many HMAC purposes; no key ids. Fix: HKDF purpose keys from
  one master key, verify-old/sign-new over the longest TTL.
- SEC-23 (L): no `__Host-` prefix, fixed names, PKCE verifier only signed. Fix: one cookie
  namer with `__Host-` in production; encrypt the verifier.
- SEC-13 (L): JWT ignores future `nbf`/`iat`; no `kid`. Fix: reject over 60 s in the future;
  `kid` with a verify-key list.
- SEC-14 (M): OIDC issuers with a trailing slash never verify; `at_hash` always required.
  Fix: strip only for discovery; check `at_hash` when present.
- SEC-21 (L): SAML replay retention fixed at 1 h. Fix: reject `NotOnOrAfter` beyond the
  retention.
- SEC-18 (M, design gap): SCIM tenant tokens parse lossily and force a global token. Fix
  now: split on the first `:`, reject malformed entries at boot, make the global token
  optional. Later: hashed per-tenant tokens.
- SEC-19 (M, design gap): key rotation needs write downtime; v1 reuses the AES key for HMAC.
  Fix: new installs get a v2 `KMS_ENCRYPTION_KEYRING`. Online re-encryption stays later.
- SEC-22 (L): no authentication audit trail; `logSecurityEvent` bypasses the logger. Fix: an
  `AuthEvents` port; route through the structured logger.
- SEC-24 (L): `signedUrl()` without expiry produces URLs that never validate. Fix: delete it.
- DX-17 (M): the starter auth schema has no `user_id` indexes and nothing prunes expired
  sessions or tokens. Fix: indexes and a scheduled prune.

Stored: session, CSRF, flash, OAuth-state, password-confirm and pending-MFA cookies, signed
mail links and JWTs (all short-lived; a verify-old window covers them); cookie names change
(users log out once); new index migration for existing apps.

### W13. Request-path performance (M-L, not breaking)

- OPS-02 (H) = PERF-01 (H): the resource journal is superlinear in concurrent executions
  (`createMany(10000)` never finishes; 1,600 concurrent Postgres transactions take 22.5 s
  against an ideal 0.64 s). Fix (prototyped by the verifier): index live resources by group
  plus a reverse-dependency index, and use them for pruning, finalize selection, the
  duplicate-name check, reverse ordering and blocked groups; full scans remain only for
  stop. Measured flat 30-50 us per execution up to 8,000 in flight; the Postgres run drops
  to 0.90 s. Incremental pruning alone stays quadratic with one resource per execution.
- OPS-03 (M): failed per-execution resources accumulate. Fix: drop the record on release
  failure (needs an app-defined throwing resource to trigger).
- DBO-09 (M): each ORM call runs 4 to 8 nested executions. Fix: one per outermost terminal;
  inner calls reuse it.
- HTTP-16 (M) = PERF-02 (M): about 305 us of server CPU per request against 8.8 us for bare
  Bun (3,372 against 108,988 rps; 1,684 against 30,243 with one query). Fix: lazy snapshot
  (read through the getter in `result()`, or the stop result reports the wrong phase), a
  token cache and the journal fix above: +35-43% on a trivial route, +87% with one query.
  Keep two executions per request: identity is established before the trusted envelope
  (TENANCY.md:51), so merging them would break CLAUDE.md item 6. Floor about 216 us.
- HTTP-05 (M) = PERF-07 (M): route compilation is quadratic and runs two to four times at
  boot (two extra passes cost 5.7 s at 4,000 paths and 28.4 s at 8,000). Fix: index the inventory by path once; skip recompiling.
- HTTP-15 (M): Eta templates are read, checked and recompiled on every render. Fix:
  `cache: !development`.

### W14. Cache (L, stored format)

- OPS-04 (H) = PERF-04: the Redis cache is capped at 100 entries by default (10,000 max) in
  one hash slot; every operation is a 20 to 30 command Lua script and reads are writes. Fix:
  per-entry keys with TTLs, generation counters for tags and prefixes. Interim: raise the
  default.
- PERF-03 (H): every model write enqueues its own invalidation job and each tag
  flush scans the whole namespace. Fix: generation counters make a flush O(1); coalesce
  invalidations per execution.

Stored: cache key layout changes; move the cache namespace version (CLAUDE.md item 3) and
extend `tests/unit/cacheNamespaceIsolation.test.ts`.

### W15. ORM correctness and performance (M, some breaking)

- DBO-07 (M) = PERF-08 (M): hydration is 12 to 30 times a raw read (100k rows: 2.2 s against
  0.15 s), mostly four `structuredClone`
  passes per value. Fix: clone once at the boundary; primitives skip cloning (measured
  265 -> 137 ms; the rest needs a lighter attribute store).
- PERF-09 (M) with DBO-20 (M): no bulk insert (10,000 creates take 13.4 s; the same
  single-row statements raw take 2.4 s, one multi-row INSERT 0.14 s),
  no query `update`/`delete`, model `increment`/`refresh`/`is`. Fix: `insertMany` (no
  observers, documented), query-level `update`/`delete`, then the smaller helpers.
- DBO-05 (M): eager loading and `whereIn` fail on Postgres above 65,535 keys. Fix: chunk keys
  inside the relation loaders (one mechanism for every dialect).
- DBO-14 (M): `hasOne` eager loading fetches every child per parent. Fix: the existing
  limited-relation window with limit 1.
- DBO-10 (M): `count()` and `paginate()` are wrong on grouped queries. Fix: a subquery count
  when `groupBy` or `having` is set.
- DBO-11 (M): `hasManyThrough` ignores the through model's soft deletes. Fix: carry the
  column in the descriptor and apply it in all three builders.
- DBO-12 (M): the `json` cast parses strings twice. Fix: always stringify on write; parse on
  read only for drivers that return text. Stored: existing JSON-string values must read back
  unchanged; add a fixture from 6.x rows.
- DBO-13 (L): the `hashed` cast trusts any `$2b$`/`$argon2` prefix. Fix: full-format check.
- DBO-15 (L): `paginate()` accepts fractional and huge input. Fix: reject non-integers with a
  typed error (the HTTP layer already caps).
- DBO-17 (L): observer gaps. Fix: `forceDeleting/forceDeleted/restoring/restored`; docs point
  at model listeners for commit-aware effects.
- DBO-25 (L): keyset `prev_cursor` echoes the current cursor; full text hardcodes
  `'english'`. Fix: rename or drop the field; a `config` option.

Breaking: the cursor field.

### W16. Operations (M, not breaking)

- OPS-07 (M): one client disconnect during drain fails shutdown, loses the final trace flush
  and exits 1. Fix: tolerate per-connection errors in drain.
- OPS-10 (M) with HTTP-24 (L): probes have no deadline, share the request pool, open a Redis
  connection per call and are unthrottled. Fix: `AbortSignal.timeout` as the acquisition
  signal; reuse the application Redis client; readiness fails before `server.stop`.
- OPS-11 (M): the shutdown budget is not wired. Fix: read it once, pass it through, the
  coordinator gets the same value plus a margin.
- OPS-12 (M) with PERF-10 (M): logs carry no request, trace, tenant or route; workers log
  plain text; logging is synchronous and unfiltered, so a slow stdout reader freezes the
  server. Fix: fixed fields written last, an Error serializer, `LOG_LEVEL`, worker output
  through the logger, then context correlation and a buffered writer.
- OPS-13 (M): no trace continuity into queue jobs and outbox deliveries. Fix: optional
  `traceparent` on queue messages and outbox rows. Stored: optional field; legacy fixture.
- OPS-21 (L): repeated signals are ignored; the framework schedule runs useless tasks. Fix:
  second signal forces exit; trim the default schedule.

### W17. Services (M, not breaking)

- OPS-05 (M): storage keys are not normalized; `..` escapes the tenant prefix on the local
  driver, and the drivers disagree. Fix: one key validator in `StorageManager` (reject empty,
  `.`, `..`, backslash, control characters).
- OPS-06 (M): SMTP has no STARTTLS, so default settings can send credentials in cleartext
  and STARTTLS-only endpoints fail. Fix: STARTTLS (required by default when not implicit
  TLS).
- OPS-16 (M): notification channels run sequentially without per-channel idempotency, so a
  retry resends every channel. Fix: one queued job per channel.
- OPS-17 (M) with RUNTIME-OPS-V01 (M): audit export has no writer API and no `audit_log`
  table in generated apps, so SIEM export fails every minute; one batch per minute,
  per-row acknowledgement. Fix: generated table and writer, batch loop, bulk ack.
- OPS-18 (M): the storage contract has no cancellation, existence check or temporary URLs.
  Fix: optional `{ signal }`, `exists`, `temporaryUrl` (additive).

---

## Phase 3: simplification, developer experience and tooling

### W18. Kernel and route API (L, breaking)

- HTTP-19 (M), with the kernel part of DX-19 and the wrapper part of SEC-16: `HttpKernel` is
  a god class with 25 `wrap*` methods. Fix: one route builder whose middleware is declared
  as route metadata and composed once.
- HTTP-20 (M): too many route-building paths with conflicting semantics. Fix: keep one;
  remove the rest.
- DX-08 (M): `make:controller` emits unbound prototype methods; four controller styles. Fix:
  one template (arrow-field handler, constructor injection) for generator, starter and docs.
- HTTP-18 (M) = DX-13: validation output is untyped and not coerced; two validators answer
  with different statuses. Fix: inferred result types first, then one schema API; readers
  throw 422 `ValidationError`.
- HTTP-06 (M): generated OpenAPI guesses security, methods and responses. Fix: carry the
  effective policy on composed handlers into the inventory.
- HTTP-17 (L): two public `parseFormBody`; the bootstrap one answers 500 on a stray `%`. Fix:
  one parser; the bootstrap export becomes a thin adapter or goes.

Breaking: removed route paths and wrappers; 422 status.

### W19. One application model, smaller surface (L, breaking)

- OPS-15 (M): two application models side by side (containers, provider contracts, config
  stores). Fix: keep `defineApp`'s model; remove the other.
- DBR-12 (M): two database stacks; the legacy query proxy routes queries into another
  database's transaction. Fix: remove the legacy stack and `createDatabaseQueryProxy`.
- DBR-13 (M): `execute()` returns a different shape per driver. Fix: `execute` returns rows,
  a new `run()` returns `{ affectedRows, insertId? }`.
- DBO-19 (M): three model-declaration paths, four event systems. Fix: the class form is
  canonical; the others go.
- DX-19 (M): the public surface is too large, with duplicates and exposed internals (473 root
  names). Fix: export only what applications use; internals move behind subpaths that are
  not documented.
- OPS-19 (L): discovery cannot be bundled; `discoverModels` behaves differently. Fix: one
  discovery contract.
- OPS-20 (L): hidden process-global state. Fix: test seams behind injected options; the
  context store stays global until W20.
- OPS-22 (L), TOOL-17 (L): dead or duplicate service API and helpers with drifted behaviour.
  Fix: delete.
- DBO-23 (L) with DX-14 (L): naive inflection, and generators name things differently from
  the ORM. Fix: one inflector with irregular and uncountable lists shared by CLI and ORM.

### W20. Packaging (L, not breaking)

- TOOL-02 (M) = PERF-12 (M): bundled subpaths duplicate much of the code (55% of core JS,
  68% of bootstrap JS) and need five identity mechanisms. Fix: one code-splitting build (measured
  -49% size); bootstrap stops inlining core modules. `Symbol.for` stores stay for duplicate
  installations.
- TOOL-04 (M): shared subpaths expose the entire root API. Fix: each shim re-exports only its
  module's own names with the real `.d.ts`.
- PERF-11 (M): the root import costs about 157 ms and 29 MB, mostly OpenTelemetry loaded
  without an exporter. Fix: load it lazily when tracing is configured.
- TOOL-13 (M): a 1,261-line hand-maintained import allowlist. Fix: a layer map that keeps the
  ambient-capability, dynamic-import and contract-file bans.
- TOOL-14 (L): redundant packaging verifiers. Fix: the identity verifier also reports dead
  copies; delete the string list.
- TOOL-15 (L): the import gate's message contradicts its rule. Fix: name the subpaths.
- TOOL-03: in W0.

### W21. Developer experience and docs (M, not breaking)

- DX-10 (M): no testing story for applications. Fix: `createTestApp()`, an in-process
  `request()` with cookie jar, CSRF and `actingAs`, a generated example test.
- DX-18 (M): wrong or missing docs, links into framework source, no API reference. Fix:
  correct the listed docs; generate an API reference.
- DBO-21 (M): ORM docs incomplete and partly wrong. Fix: document `chunkById`, soft deletes,
  scopes, the undefined-filter rule.
- TOOL-08 (M): CLAUDE.md and README describe a different repository. Fix: correct the full
  subpath list and the commands.
- DX-20 (L): generated project noise. DX-21 (L): `strata dev` does not restart for new jobs,
  listeners, modules or migrations. DX-22 (L): CLI and generator polish. Fix each as
  reported.
- DX-01: in W0. DX-11: in W9. DX-14: in W19. DX-15: in W4. DX-17: in W12.

### W22. Contributor tooling and CI (M, not breaking)

- TOOL-07 (M): CI is one serial 19-minute step with repeated builds and a redundant job.
  Fix: split jobs, build once, drop `test-parallel`.
- TOOL-06 (M): local checks need Docker when MySQL URLs are unset or with more than one
  worker. Fix: skip MySQL instead of `docker compose exec`.
- TOOL-12 (L): MySQL integration tests fail instead of skipping. Fix: the same gate.
- TOOL-09 (M): the published CLI (3.8k lines) has no coverage gate and no cast ratchet. Fix:
  add both with baselines (9 single casts in CLI; 12 single and 1 double in starter).
- TOOL-10 (M): under `--isolate` the preload resets and reseeds the database once per file.
  Fix: once per worker.
- TOOL-11 (L): unused scripts. Fix: delete them.
- TOOL-16 (L): a port race fixed by retry and real 31-second sleeps. Fix: move the slow
  qualification test to its own job; remove the race.
- TOOL-18 (L): "unit" tests depend on services, npm and a prebuilt dist. Fix: move them to
  integration.
- RP-03 (L): 86 single casts remain. Fix: lower the ratchet as each workstream removes casts.
- QQ-02 (L): legacy quarantine formats are hand-written. Fix: capture them (with W9).
- TOOL-01, TOOL-05, RP-01, RP-02: in W0.

---

## Breaking changes for UPGRADING.md (7.0)

| Workstream | Change |
|---|---|
| W1 | Unset `APP_ENV` means production; missing pepper, weak keys, `log` mail and silent config fallbacks fail boot |
| W2 | Trusted proxies must be configured to honour forwarded addresses |
| W3 | Basic auth opt-in on token and JWT apps; MFA over Basic stops working; login counters reset at deploy |
| W4 | Fail-open membership helpers and two auth subpaths removed |
| W5 | A `BYPASSRLS` login is required; a generated migration replaces RLS policies |
| W6 | Undefined filter values throw; `associate`/`dissociate` no longer write |
| W7 | No implicit migrations; `CREATE TABLE` without `IF NOT EXISTS`; custom runners get the dialect from the connection |
| W8 | MySQL timestamp columns become `DATETIME(3)` |
| W9 | Sync `dispatch` no longer rethrows job failures |
| W10 | `outbox.replay` returns a boolean |
| W11 | Path-based CSRF exemptions replaced by route metadata |
| W12 | Cookie names change (one logout); signed links and JWTs re-signed with purpose keys |
| W15 | Keyset `prev_cursor` renamed or removed |
| W18 | One route builder; validation readers answer 422 |
| W19 | Legacy application model, database stack, model forms and dead exports removed; `execute` returns rows only |

## Stored formats touched

| Format | Workstream | Compatibility plan |
|---|---|---|
| RLS policies and roles | W5 | Generated migration; deployment provisions the bypass login |
| Redis login throttle keys | W3 | New layout; counters reset (window at most 15 min) |
| Redis queue messages, `failed_job` | W9 | Read as today; 6.0 fixture captured; Streams replay accepts bare UUIDs |
| Outbox rows | W10, W16 | New reason codes and optional `traceparent`; 6.x rows list and replay |
| MySQL timestamp columns | W8 | Generated migration to `DATETIME(3)` |
| Cookies, signed links, JWTs | W12 | Verify-old/sign-new window over the longest TTL |
| Auth tables | W12 | New index migration |
| Encrypted fields | W12 | v2 keyring for new installs only |
| `json` cast columns | W15 | 6.x values read back unchanged (fixture) |
| Cache keys | W14 | New namespace version |

## Index of every ID

Every ID from the audits appears in exactly one workstream above, either as an owner or
folded into its owner:

- W0: DX-01, TOOL-01, TOOL-03, TOOL-05, RP-01, RP-02, OB-05, DBR-24, HTTP-07
- W1: SEC-01, SEC-02, SEC-06, HTTP-03, HTTP-08, HTTP-V01, HTTP-V02, DX-06, DX-16, DX-23,
  OPS-09, OPS-14
- W2: HTTP-01, HTTP-04, HTTP-10, HTTP-11, OPS-08, PERF-05, PERF-06
- W3: SEC-05, SEC-V01, SEC-09, SEC-10, SEC-17, SEC-20, HTTP-09
- W4: DX-02, DX-03, DX-15, DX-V01, SEC-08, SEC-11, SEC-15, SEC-16, SEC-25
- W5: SEC-03, SEC-04, SEC-07, DBR-02, DBR-03, DBR-04, DBR-14, DBO-03
- W6: DBO-01, DBO-02, DBO-04, DBO-06, DBO-08, DBO-16, DBO-18, DBO-24, DBO-V01, DBO-V02
- W7: DBR-06, DBR-07, DBR-18, DBR-19, DBR-22, DX-05, DX-12, DX-V03
- W8: DBR-01, DBR-05, DBR-08, DBR-09, DBR-10, DBR-11, DBR-15, DBR-16, DBR-17, DBR-20,
  DBR-21, DBR-23, DBR-25, DBR-V01, DX-04, DX-07, DBO-22, HTTP-25
- W9: QP-01, QP-02, QP-03, QP-04, QP-05, QQ-01, DX-09, DX-11, DX-V02, PERF-13
- W10: OB-01, OB-02, OB-03, OB-04, DBR-V02
- W11: HTTP-02, HTTP-12, HTTP-13, HTTP-14, HTTP-21, HTTP-22, HTTP-23, PERF-14
- W12: SEC-12, SEC-13, SEC-14, SEC-18, SEC-19, SEC-21, SEC-22, SEC-23, SEC-24, DX-17
- W13: OPS-02, OPS-03, PERF-01, PERF-02, PERF-07, DBO-09, HTTP-05, HTTP-15, HTTP-16
- W14: OPS-04, PERF-03, PERF-04
- W15: DBO-05, DBO-07, DBO-10, DBO-11, DBO-12, DBO-13, DBO-14, DBO-15, DBO-17, DBO-20,
  DBO-25, PERF-08, PERF-09
- W16: OPS-07, OPS-10, OPS-11, OPS-12, OPS-13, OPS-21, HTTP-24, PERF-10
- W17: OPS-05, OPS-06, OPS-16, OPS-17, OPS-18, RUNTIME-OPS-V01
- W18: HTTP-06, HTTP-17, HTTP-18, HTTP-19, HTTP-20, DX-08, DX-13
- W19: OPS-15, OPS-19, OPS-20, OPS-22, DBR-12, DBR-13, DBO-19, DBO-23, DX-14, DX-19, TOOL-17
- W20: TOOL-02, TOOL-04, TOOL-13, TOOL-14, TOOL-15, PERF-11, PERF-12
- W21: DX-10, DX-18, DX-20, DX-21, DX-22, DBO-21, TOOL-08
- W22: TOOL-06, TOOL-07, TOOL-09, TOOL-10, TOOL-11, TOOL-12, TOOL-16, TOOL-18, RP-03, QQ-02
