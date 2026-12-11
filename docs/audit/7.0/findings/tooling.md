# Tooling audit (repository health, packaging, scripts, CI, tests)

Auditor area: `tooling`. Repository at fd925219. Local Bun 1.4.4 (`.bun-version` says 1.4.5).
Scratch files: `/tmp/claude-0/s/584444167283/scratchpad/audit/tooling/`. Builds were made in a
detached worktree under that folder (now removed); the repository was not modified.

Summary: 2 high, 10 medium, 6 low.

---

### TOOL-01 Non-isolated test commands fail: `mock.module()` leaks across files (resolves RP-02)
- Severity: high   Category: DX
- Evidence: package.json scripts `unit` (`bun test tests/unit`), `unit:parallel`, `test:all`,
  `validate` all run without `--isolate`. Ten files call `mock.module()` and "undo" it with
  `mock.restore()`, which does not undo module mocks in Bun: tests/unit/cli/scheduleRunWorker.test.ts:23,51,
  tests/unit/cli/routeListEmpty.test.ts:11, tests/unit/cli/databaseCommands.test.ts:20,39,58,
  tests/unit/cli/migrateStatusEmpty.test.ts:12, tests/unit/cli/tinkerPreload.test.ts:30,
  tests/unit/cli/openapiCommands.test.ts:128, tests/fixtures/generatedSecurityAppOwnerConsumer.ts,
  tests/unit/fixtureSchemaOwner.test.ts:49, tests/unit/etaViewEngineMissingPeer.test.ts:14,
  tests/unit/bun14Features.test.ts:61. README.md:135-136 says "`bun run unit` keeps the
  sequential run CI uses"; CI actually runs `test:coverage` (scripts/assert-core-coverage.ts:27-37,
  `--isolate --parallel=2`). The preloads (tests/preloadWorkerEnvironment.ts, tests/preloadEnv.ts,
  tests/globalSetup.ts) hold no per-file state; the shared state is the module registry.
- Proof:
  ```
  # two files, alone vs together
  ci-env.sh bun test tests/unit/cli/tinker.test.ts                       -> 7 pass 0 fail
  ci-env.sh bun test tests/unit/cli/scheduleRunWorker.test.ts tests/unit/cli/tinker.test.ts
      at bootQueueApplication (tests/unit/cli/scheduleRunWorker.test.ts:25:23)   <- mock from the other file
  (fail) createTinkerContext > exposes container and facades
  (fail) createTinkerContext > mailer and storage facades ...
  (fail) createTinkerContext > assignTinkerGlobals exposes globals ...      -> 6 pass 3 fail
  same two with --isolate                                                  -> 9 pass 0 fail
  # one directory
  ci-env.sh bun test tests/unit/cli            -> 595 pass, 18 fail, 2 errors (103 s)
  ci-env.sh bun test --isolate tests/unit/cli  -> 616 pass, 0 fail (106 s)
  # minimal repro in audit/tooling/mockprobe (a.test mocks ./mod, afterAll mock.restore(); b.test imports ./mod)
  bun test ./a.test.ts ./b.test.ts   -> Received: "mocked"  (fail) b sees real module
  bun test --isolate ...             -> 2 pass 0 fail
  ```
  All 18 directory failures trace to three mocking files (scheduleRunWorker → tinker,
  queueApplication, monorepoQueueScheduleCommands; routeListEmpty → routeList, openapiGenerate).
  The JUnit report (audit/tooling/cli-noiso.xml) shows a directory run executes files in readdir
  order (clientIp, starterRuntimeProvisioning, scheduleRunWorker, ...), not sorted, so the failing
  set changes with the filesystem. Note also that `bun test tests/unit/cli` is a substring filter:
  it ran tests/unit/clientIp.test.ts too.
- Impact: The commands the README documents produce false failures that look like real
  regressions. Contributors and agents chase them or learn to ignore failures. E2E
  (scripts/run-e2e.ts:53-62) also runs without `--isolate`, so isolation differs by runner.
- Simplest fix: Add `--isolate` to `unit`, `unit:parallel`, `test:all` (or delete them, see
  TOOL-11). Make one rule: every runner isolates. Replace the ten `mock.module` uses with
  injected dependencies (the CLI commands import their collaborators directly, which is why
  tests patch modules). Correct README.md:135-136. Not breaking.
- Effort: S (flags and docs), M (remove `mock.module`)

### TOOL-02 The packaging model needs five identity mechanisms; one code-splitting build would do
- Severity: high   Category: simplicity
- Evidence: scripts/sync-package-subpaths.ts:20-277 (subpath lists), scripts/core-shared-subpaths.ts
  (37 shared shims, 25 canonical standalone subpaths), packages/strata-core/package.json (1,143
  lines; `build:subpaths` is a 15,803-character generated command), 296 tracked generated
  entry/internal files, src/core/runtime/asyncContextStore.ts (globalThis `Symbol.for` registry),
  `#strata-*` private imports (package.json:12-19). A module is shared or copied depending on
  whether a source line imports it as `@getstrata/core/x` (110 files) or relatively (264 files).
  Identity therefore rests on five mechanisms a contributor must keep in mind: inline copies,
  shared root shims, standalone externals, self-import versus relative import, package-private
  `#` imports, plus `Symbol.for` stores for AsyncLocalStorage. Packaging tooling: 19 scripts,
  2,850 lines.
- Proof (built in a worktree; measurements in a clean consumer outside any tsconfig):
  ```
  current core dist: 216 JS files, 2,332,869 bytes JS; index.js 648,432
  modules inlined in more than one built file: 231 of 320 (asyncContextStore 35 copies, appEnv 30,
  appKeyPrefix 24, jobRunner 16, tenantContext 13, requestMetaContext 13)   [audit/tooling/module-copies.txt]
  cold import (best of 5):  @getstrata/core 147 ms | /http (shim) 149 ms, 473 exports |
                            /database/model (shim) 146 ms, 473 exports | /http/cookies 10 ms | /queue/redisQueue 21 ms
  experiment audit/tooling/split/build.ts: ONE Bun.build({splitting:true}) over index + all 212 subpaths
    build ok, 134 ms, 406 outputs, 1,177,749 bytes JS (-49%)
    instanceof classes 35, duplicated 0 (verify-instanceof-identity logic)
    evaluated 212 entries, failed 0
    @getstrata/core 158 ms | /http 15 ms, 68 exports | /database/model 22 ms, 25 exports | /http/cookies 10 ms
    verify-core-cold-imports.ts --package-dir=split/pkg: passes all identity checks except one line
      that relies on the shim leak (TOOL-04): model.defineRepository -> with that line pointed at
      root: "Cold public imports and canonical class identities OK (6 fresh processes)"
  ```
- Impact: Every new subpath or cross-module import is a packaging decision. Mistakes are
  caught only after a build by verifiers (and TOOL-03 shows one they miss). The package is
  twice the size it needs to be, and the 37 shim subpaths load the whole root, so the cold-import
  goal holds only for the bundled ones.
- Simplest fix: Build each package once with `bun build --splitting` over the root and every
  public entry. Delete shims, the standalone list, `#strata-*` imports, `renderCoreSharedShim`,
  write-*-shims, verify-bundled-subpaths and the self-import versus relative-import rule; keep
  the cold-import and identity verifiers as regression tests (they become trivially true).
  What breaks: shared subpaths stop exposing all 473 root names (TOOL-04); chunk file names are
  hashed (deep imports into dist break; they are unsupported anyway); stack traces show chunk
  names unless source maps ship; it relies on Bun's code-splitting, so pin a Bun version and keep
  the cold-import verifier. Breaking only for consumers of the shim leak; document in UPGRADING.
- Effort: M

### TOOL-03 Root bundle carries a dead second copy of the ORM (72.6 KB, 11%) from one relative import
- Severity: medium   Category: performance
- Evidence: src/framework/public-api.ts:381 `export { projectPluck, uniqueColumnSelect } from
  '../core/database/repositoryQuery.ts'` pulls repositoryQuery.ts, baseRepository.ts and the
  repository read/write modules into dist/index.js, while the live classes come from
  `#strata-orm-runtime`. `static {}` blocks stop tree shaking. scripts/verify-instanceof-identity.ts:8-9
  ignores copies "the bundler leaves unreferenced", so nothing reports it.
- Proof:
  ```
  dist/index.js:4675  BaseRepository as BaseRepository2 ... from "#strata-orm-runtime"   (live)
  dist/index.js:9123  class BaseRepository3 {         referenced only at 9123 and 9177 (inside itself)
  dist/index.js:9424  class RepositoryQuery {         dead twin of RepositoryQuery2 (export at 18053)
  lines 8177-9870 = 66,992 bytes of ORM modules duplicated from internal/ormRuntime.js
  worktree: change line 381 to import from '../core/database/pluck.ts', rebuild
    index.js 648,432 -> 575,786 bytes; "class BaseRepository" 1 -> 0; "class RepositoryQuery" 1 -> 0
  ```
- Impact: Every app that imports the root parses 73 KB of unreachable code at startup. More
  importantly it shows the model's fragility: one import spelling silently duplicates modules,
  and a live copy instead of a dead one would split identity or state.
- Simplest fix: Import from `pluck.ts` (one line). Make the identity verifier fail on dead
  copies of identity classes too, or adopt TOOL-02. Not breaking.
- Effort: S

### TOOL-04 Shared subpaths expose the entire root API; three subpaths are root aliases with root types
- Severity: medium   Category: DX
- Evidence: scripts/core-shared-subpaths.ts:84-90 renders `export * from "../index.js"`;
  scripts/write-core-shared-shims.ts:17-27 writes `database/model.d.ts`, `database/baseRepository.d.ts`,
  `database/repositoryQuery.d.ts` as `export * from "../../framework/public-api"`. In the
  repository, tsconfig.json paths resolve `@getstrata/core/database/model` to the narrow
  src/core/database/model.ts, so the repository type-checks a different API than the package ships.
- Proof:
  ```
  consumer of current dist: import * from '@getstrata/core/http'            -> 473 exports (root has 473)
                            import * from '@getstrata/core/database/model'  -> 473 exports
  dist/entries/database/model.d.ts:  export * from "../../framework/public-api";
  scripts/verify-core-cold-imports.ts:150 asserts model.defineRepository === definitions.defineRepository;
    defineRepository is not exported by src/core/database/model.ts; the check passes only through the leak
  ```
- Impact: Apps can import any root name through any shared subpath (types allow it for the
  three aliases), so the public surface is wider than designed and cannot be narrowed later
  without a break. Granular subpaths that are really the root defeat their purpose.
- Simplest fix: Ship each subpath's own exports only (falls out of TOOL-02); remove the three
  alias subpaths or give them their module's real types. Breaking for consumers that use the
  leak; document in UPGRADING.
- Effort: S (with TOOL-02)

### TOOL-05 tinkerPreload test leaves `process.exitCode = 1`: non-parallel runs exit 1 with 0 failures
- Severity: medium   Category: bug
- Evidence: tests/unit/cli/tinkerPreload.test.ts:26,44,83-84 restore with
  `process.exitCode = previousExitCode` where the previous value is `undefined`; in Bun that does
  not reset an exit code of 1. scripts/assert-core-coverage.ts:30 adds `--parallel` only when
  `STRATA_TEST_WORKERS > 1`; :69 `bunTestsFailed` treats any non-zero exit as failure
  (scripts/bun-test-output.ts:49-52).
- Proof:
  ```
  ci-env.sh bun test --isolate tests/unit/cli/tinkerPreload.test.ts  -> 1 pass 0 fail, rc=1 (3 of 3 runs)
  ci-env.sh bun test --isolate tests/unit/cli                         -> 616 pass 0 fail, rc=1
  ci-env.sh bun test --parallel=2 --isolate tinkerPreload + tinker    -> rc=0 (worker exit codes ignored)
  bun -e "process.exitCode=1; process.exitCode=undefined" -> rc=1 ; node same -> rc=0
  ```
- Impact: CI passes only because `--parallel` hides the exit code. `STRATA_TEST_WORKERS=1 bun run
  test:coverage` (the only option without Docker, TOOL-07) and any sequential run fail with
  "Core tests failed. bun test exit 1; fail count 0."
- Simplest fix: Restore with `process.exitCode = previousExitCode ?? 0`, and add a preload
  `afterAll` that asserts `process.exitCode` is unset so the next leak fails where it starts.
- Effort: S

### TOOL-06 Local checks need Docker even with native services; the pre-push hook is the whole 19-minute CI
- Severity: medium   Category: DX
- Evidence: scripts/with-host-env.sh:14-20 runs `docker compose exec -T mysql cat ca.pem` unless
  both MySQL URLs are set, and defaults to the compose ports (54329). scripts/test-workers.ts:21
  defaults `STRATA_TEST_WORKERS=2`, and each extra worker `docker run`s Postgres, MySQL and Redis
  (test-workers.ts:118-200). scripts/pre-push.sh:36-41 runs `validate:host` whenever `docker info`
  works. The e2e suite also starts owned Docker containers (Mailpit, generated Docker images).
  No preflight checks that Postgres and Redis are up (CLAUDE.md asks humans to check by hand).
- Proof:
  ```
  env -u MYSQL_URL -u MYSQL_OBSERVABILITY_ADMIN_URL sh scripts/with-host-env.sh echo reached
    -> failed to connect to the docker API at unix:///var/run/docker.sock ...   (command never runs)
  CI main run 48850639954, job "test": one step of 1,131 s; the last 5 main runs took 16.6-20.7 min.
  ```
  With native Postgres and Redis (this container), `validate:host` and default `test:coverage`
  cannot start; with `STRATA_TEST_WORKERS=1` they hit TOOL-05 and the MySQL failures (TOOL-12).
- Impact: Clone to green needs Docker, Postgres 18, MySQL 8.4, Redis, Chromium and npm, and about
  20 minutes per full run. A 20-minute pre-push hook gets bypassed (`LEFTHOOK=0` is already the
  documented habit), so pushes are effectively gated by CI only.
- Simplest fix: Let with-host-env.sh take URLs from the environment without Docker; default
  `STRATA_TEST_WORKERS=1` locally; add a 1-second preflight (TCP probe of each URL) to
  `validate:host` and `test:coverage`. Make pre-push run static checks, tooling tests and an
  affected-tests run; leave the full suite to CI. Not breaking.
- Effort: S

### TOOL-07 CI: one serial 19-minute step, repeated builds, and a redundant job
- Severity: medium   Category: performance
- Evidence: .github/workflows/ci.yml:66-89 runs everything in one step: builds, then
  `validate:ci` (which builds core twice more and bootstrap twice more through `build:*` and
  `verify:*`), then `verify:framework` again. ci.yml:17-48 `test-parallel` starts Postgres, MySQL
  and Redis and builds both packages to run five service-free files (scripts/test-parallel.sh)
  that `test:coverage` already runs. `bun audit` runs in both ci.yml:106 and security.yml:43.
- Proof (CI log of run 48850639954, job 150214820041, audit/tooling/ci-test-job.log):
  ```
  "$ bun run --filter @getstrata/core build" 4 times; bootstrap build 3 times; verify-core-shared-subpaths 2 times
  18:45:43-18:45:57 validate:static (14 s)          18:46:07-18:48:32 verify:generated-app (2 m 25 s)
  18:48:32-18:51:22 test:coverage (4,852 tests / 578 files)
  18:51:22-19:03:55 test:e2e (serial phase: 28 files, 469 s; parallel phase about 4.7 min)
  test-parallel job: 48 s, of which "Start services" 29 s; its 5 test files reference no service
  ```
- Impact: Wall time is the sum of all phases; a failure shows only as "Install dependencies and
  run checks" with an 11,000-line log. E2E is 65% of the time and mostly serial
  (scripts/e2e-test-plan.ts:26-55: new files default to serial).
- Simplest fix: Split into parallel jobs (static + package verify; coverage; e2e serial shards;
  e2e parallel), build once and share dist as an artifact, remove the trailing
  `verify:framework`, delete the `test-parallel` job (or fold `--parallel` into coverage, which
  already uses it), keep `bun audit` in one workflow. Not breaking.
- Effort: M

### TOOL-08 CLAUDE.md and README describe a different repository from the one that runs
- Severity: medium   Category: docs
- Evidence and proof (by reading, each with the contradicting source):
  1. CLAUDE.md "Lists live in scripts/core-shared-subpaths.ts": the subpath lists (`CORE_SUBPATHS`,
     `BOOTSTRAP_SUBPATHS`) and the special path rules (two copies of `indexModules`) live in
     scripts/sync-package-subpaths.ts:20-277, 280-318, 388-399.
  2. CLAUDE.md "100% functions and lines for src/core and src/bootstrap": the gate enforces every
     file under src/ (scripts/assert-core-coverage.ts:79; CI log "526 enforced, 1 exempt"), including
     src/cli, src/db, src/config and src/domain, and none of the published packages/strata-cli/src (TOOL-09).
  3. CLAUDE.md "publishable packages under packages/ are built from src through their entries/ shims":
     only core and bootstrap are; @getstrata/cli ships its own TypeScript (`files: ["cli.ts","src"]`),
     starter and create-strata build from packages/strata-starter/src.
  4. README.md:136 "`bun run unit` keeps the sequential run CI uses": CI never runs it (TOOL-01).
  5. README.md:127 / CLAUDE.md "tests whose services are missing are skipped with a reason": three
     MySQL files fail instead (TOOL-12).
  6. Neither mentions `--isolate`, `SKIP_FIXTURE_TEST_BOOTSTRAP=1` (TOOL-10) or `STRATA_TEST_WORKERS`
     (TOOL-06), which decide whether a local run works.
  7. The import-boundary allowlist (TOOL-13) and the self-import versus relative-import rule (TOOL-02)
     are not described at all.
- Impact: The file written for coding agents sends them to the wrong file for the most common
  packaging change and hides the three settings that make local test runs work.
- Simplest fix: Correct the seven points; add a "Running tests" section with the exact
  single-file command (`SKIP_FIXTURE_TEST_BOOTSTRAP=1 bun test --isolate <file>`).
- Effort: S

### TOOL-09 The published CLI (3.8k lines) has no coverage gate and no cast ratchet
- Severity: medium   Category: DX
- Evidence: bunfig.toml `coveragePath = ["src"]`, `coveragePathIgnorePatterns` includes
  `packages/**`; scripts/assert-core-coverage.ts:79 scans `src/**/*.ts` only;
  scripts/check-type-casts.ts:145 scans `src/**/*.ts` only. packages/strata-cli/src: 35 files,
  3,807 lines, published as @getstrata/cli; packages/strata-starter/src: 36 files, 9,678 lines.
  The ledger's QP-03 and OB-04 defects live in packages/strata-cli/src/queueFailed.ts and
  applicationCommands.ts.
- Proof: by reading the globs above; `grep` finds roughly 6 and 7 single-step casts in the two
  package sources that the ratchet does not count.
- Impact: The operator-facing commands (queue:retry, outbox:work, schedule:run) are the code
  least protected by the repository's own quality gates.
- Simplest fix: Add `packages/strata-cli/src` (and the starter `src`) to the coverage and cast
  globs with a ratchet baseline. Not breaking.
- Effort: M

### TOOL-10 Under `--isolate`, the preload resets and reseeds the fixture database once per test file
- Severity: medium   Category: performance
- Evidence: tests/globalSetup.ts:9-17 runs `freshDatabase({ seed: true })` unless
  `SKIP_FIXTURE_TEST_BOOTSTRAP=1`; with `--isolate` Bun runs preloads for every file. The flag is
  set only in CI and the scripts, not documented for contributors.
- Proof:
  ```
  probe (audit/tooling/preloadprobe): 3 files -> preload runs: isolate 3, no isolate 1, parallel+isolate 3
  own database audit_tooling_test (created and dropped), 3 small files with --isolate:
    without SKIP: 5,601 ms, "Database reset complete" x3      with SKIP=1: 1,406 ms, 0 resets
  ```
- Impact: About 1.4 s extra per file (about 13 minutes over 578 files), and a parallel run
  against one database drops tables under tests running in another worker. The obvious
  command `bun test --isolate tests/unit` is slow and destructive by default.
- Simplest fix: Reset the fixture database once per run (a setup script before `bun test`, or
  per worker keyed by `BUN_TEST_WORKER_ID`), not in a per-file preload; invert the flag so
  resetting is opt-in. Not breaking.
- Effort: S

### TOOL-11 101 scripts and 62 package scripts: 18 scripts and about 15 package scripts are unused
- Severity: medium   Category: simplicity
- Evidence: audit/tooling/script-refs.txt (each script grepped across package.json files,
  workflows, lefthook, scripts, tests, docs, Dockerfile, src, packages):
  - Referenced nowhere (3,514 lines): 5 codemods for finished migrations (codemod-core-self-imports,
    codemod-granular-subpath-imports, codemod-module-imports, codemod-restore-env, codemod-test-subpaths),
    5 `characterize-*` "opt-in feasibility" scripts plus 2,814 lines of scripts/fixtures/m1-*,
    qualify-bun-mysql, report-starter-pairwise, verify-starter-pairwise, verify-nested-morph-ownership,
    audit-public-api-surface, backup-db.sh, restore-db.sh, resolve-bun-version.sh.
  - 25 scripts (12,261 lines, half of scripts/) are e2e test bodies that thin tests in tests/e2e
    spawn and judge by stdout substrings (for example tests/e2e/modelGenerator.test.ts:4-25).
  - Package scripts referenced by nothing: `validate`, `test:all`, `integration` (runs 2 of 77
    integration files), `smoke`, `test:host`, `fixture:fresh`, `test:e2e:serial`, `openapi:validate`,
    `verify:shared-subpaths`, `format:style`, `deps:dedupe`, `verify:docker-runtime`, `smoke:webview`;
    `unit`/`unit:parallel` only in the README. `validate`, the obvious name, runs `lint` (not
    `lint:ci`), non-isolated unit tests and 2 integration files, nothing like CI.
  - bunfig.parallel.toml is read by nothing; bunfig.toml ignores `src/listeners/**`, which does not exist.
- Proof:
  ```
  bun scripts/codemod-module-imports.ts   (in the worktree) -> "No src/modules directory; nothing to codemod."
  ls src/listeners -> No such file or directory ; grep bunfig.parallel -> no references
  ```
- Impact: A contributor cannot tell which of 163 entry points matter; stale ones (`validate`,
  `integration`) give false confidence or false failures.
- Simplest fix: Delete the unused scripts and package scripts; move e2e bodies under tests/e2e as
  real tests; keep a short package.json list: `check`, `test` (isolated), `test:coverage`, `test:e2e`,
  `validate:static`, `validate:host`, `verify:packages`. Not breaking (no external consumers).
- Effort: S

### TOOL-12 MySQL integration tests fail instead of skipping when MySQL is absent
- Severity: low   Category: DX
- Evidence: tests/integration/mysqlRepositoryWrites.integration.test.ts:52 (7 tests),
  tests/integration/fieldEncryptionRotation.integration.test.ts:679,
  tests/integration/accountStatePersistence.integration.test.ts:199 throw when
  `MYSQL_OBSERVABILITY_ADMIN_URL` is unset, instead of using `testWithInfrastructure`
  (tests/helpers/infrastructure.ts:13-23).
- Proof: `ci-env.sh bun test --isolate tests/integration` -> 506 pass, 36 skip, 9 fail; every
  failure is "MYSQL_OBSERVABILITY_ADMIN_URL required" / "MySQL qualification fixture required".
- Impact: Contradicts the documented local behaviour; noise that hides real failures.
- Simplest fix: Use the gate in these files; add a tooling test that every test file that reads a
  service URL wraps its tests in the gate.
- Effort: S

### TOOL-13 A 1,261-line hand-maintained import allowlist guards 104 core modules
- Severity: medium   Category: simplicity
- Evidence: scripts/check-application-boundary.ts:15-757 lists allowed value and type import edges
  per file for 104 src/core modules, with its own tokenizer (:846-1015). Run by `validate:static`.
- Proof: by reading; `git log` shows the file changed in 13 of the last 156 commits.
- Impact: Adding an import to a listed module fails static checks until the contributor finds
  and edits this table; the rule is not in CLAUDE.md. Per-file tables drift toward "allow
  whatever the code does now", which defeats a boundary check.
- Simplest fix: Replace with a few layer rules by directory (for example contracts may import
  only contracts; runtime may not import http) expressed in Biome `noRestrictedImports` overrides
  or a 50-line layer map. Not breaking.
- Effort: M

### TOOL-14 Redundant and incomplete packaging verifiers
- Severity: low   Category: simplicity
- Evidence: scripts/verify-bundled-subpaths.ts:11-42 hand-lists 29 entries that must not inline
  `HttpError`/`ValidationError`; scripts/verify-instanceof-identity.ts already checks both (its target
  set includes HttpError and ValidationError). The generic verifier misses module-state identity
  (registries, WeakMaps, `Symbol()` brands); only the Prometheus registry is special-cased
  (verify-bundled-subpaths.ts:69-82). verify-instanceof-identity runs only in `verify:bootstrap`, not
  in the pre-push path (scripts/pre-push.sh:21-31). The `test:tooling` hand list omits
  tests/unit/instanceofIdentity.test.ts (6 pass in 43 ms, no services).
  scripts/write-bootstrap-shared-shims.ts:11 hard-codes the six `application` exports.
- Proof: instanceofTargets over src -> 35 names including HttpError and ValidationError; the
  verifier run on the worktree build: "Instanceof class identities OK (35 classes checked across 261 built files)".
- Impact: Two lists to maintain for one rule; a new state-bearing module can split silently.
- Simplest fix: Delete the HttpError list; run identity in pre-push; derive `test:tooling` from a
  directory (tests/tooling/). TOOL-02 removes most of this.
- Effort: S

### TOOL-15 Error message of the module-import gate contradicts its rule
- Severity: low   Category: DX
- Evidence: scripts/check-module-imports.ts:66 rejects `from '@getstrata/core'`; :79 tells the
  user "Use @getstrata/core or @getstrata/bootstrap instead".
- Proof: by reading.
- Impact: The fix the message suggests is the violation.
- Simplest fix: "Use granular subpaths such as @getstrata/core/http/response".
- Effort: S

### TOOL-16 Flaky and slow tests: a port race fixed by retry, and real 31-second sleeps
- Severity: low   Category: DX
- Evidence: tests/helpers/freePort.ts:1-27 probes port 0, releases it, then binds (TOCTOU) and
  retries on EADDRINUSE (commit e440733f "retry the port race"); the root cause is that
  generated apps need APP_URL before binding. Other flake fixes: c96d1195 (tests failing when
  Redis or Postgres were unreachable: 30 s kill, 5 s timeout, intermittent 503), 234a69c8 (a timer
  raced Postgres). tests/integration/bunSqlTimers.integration.test.ts:127-143 sleeps 31.6 s of real
  time to qualify Bun's own pool defaults.
- Proof (JUnit, `--isolate`):
  ```
  tests/integration (77 files, 170 s): bunSqlTimers 57.4 s, generatedRuntimeProvisioning 18.1 s,
    initialAdmin 15.2 s, starterAccountState 12.0 s, fixtureSchemaOwner 11.0 s
  tests/unit/cli (68 files, 117 s summed): starterMatrix 38.7 s, starterGenerate 29.7 s,
    starterMfaEnrollment 14.7 s, starterWorkTrackerInstalled 14.0 s (83% of the directory)
  tests/unit/database (54 files): 13 s
  ```
- Impact: One third of integration time is a sleep testing Bun, not Strata; the port race is
  hidden, not removed.
- Simplest fix: Let apps bind port 0 and derive APP_URL from the bound port in tests; move
  driver qualification out of the coverage run (or fake the clock). Not breaking.
- Effort: M

### TOOL-17 Unused exports and duplicated helpers with drifted behaviour
- Severity: low   Category: simplicity
- Evidence: audit/tooling/unused-exports.ts (heuristic: exports of non-public modules that no
  other file names) found 16 exports referenced nowhere, for example
  src/core/database/schema/grammars/compileStatements.ts (`compileColumn`, `compileDropTable`,
  `compileIndex`), src/bootstrap/routeCompiler.ts (`immutableCopy`, `normalizeRoutePath`),
  src/core/tenant/postgresAppRole.ts:461 (`LEGACY_POSTGRES_SUPERUSER_PASSWORD`),
  src/domain/auth.ts (`USER_ROLES`), src/config/features.ts (`readFeatureFlags`), and 34 used only by
  tests (src/config/auth.ts `authConfig`, src/config/database.ts `databaseConfig`, ...).
  Duplicates: `normalizeMimeType` in src/core/http/parseMultipartUpload.ts:7 (empty ->
  'application/octet-stream'), uploads.ts:35, uploadContent.ts:3, media/imageTransform.ts:39 (empty
  -> ''); `escapeHtml` in mail/markdownMail.ts:14, mail/sanitizeMailHtml.ts:22, view/webErrorView.ts:40
  (none escape `'`; `Bun.escapeHTML` does).
- Proof: `bun audit/tooling/unused-exports.ts` -> lists in audit/tooling/unused.txt.
- Impact: Dead surface and three slightly different answers to the same question.
- Simplest fix: Add an unused-export check (knip or a script like the one above) to
  `validate:static`; share one MIME normaliser and use `Bun.escapeHTML`.
- Effort: S

### TOOL-18 "Unit" tests depend on services, npm and a prebuilt dist
- Severity: low   Category: DX
- Evidence: of 501 files in tests/unit, 58 use database or Redis helpers, 8 pack and install
  generated apps (scripts/candidate-packages.ts:39 runs `npm pack` on packages/*, which reads
  dist), and tests/unit/corePackageSingleton.test.ts, bootstrapSubpaths.test.ts,
  bootstrapAuthContext.test.ts, fieldEncryptionAuth.test.ts and
  tests/integration/fieldEncryptionRotation.integration.test.ts:751 import packages/*/dist directly.
  Nothing rebuilds or checks freshness: the main checkout's dist (18:04) predates HEAD (#464).
  372 test files sit flat in tests/unit.
- Proof: grep counts above; `ls -la packages/strata-core/dist/index.js` vs `git log -1`.
- Impact: Editing src and rerunning one of these tests exercises stale code; "unit" does not
  tell a contributor what a test needs.
- Simplest fix: Move service, package and dist tests to tests/integration or tests/e2e; have
  dist-reading tests assert freshness (compare a build stamp with src mtime) or build first.
- Effort: M

---

## Checked and sound
- `validate:static` is fast (14 s in CI) and `test:tooling` matches its claim (369 tests, 1.7 s).
- Package builds are fast (core 1.1 s, bootstrap 1.2 s with tsc 7); repeated builds cost
  confusion, not time.
- The current build has no live duplicate of any class compared with `instanceof` (verifier OK,
  35 classes), and root and subpath identities match in a clean consumer (BaseRepository, Model,
  HttpError, ValidationError, Notification, FailedJobRepository); all 212 public entries evaluate.
- AsyncLocalStorage carriers dedupe through `Symbol.for` (src/core/runtime/asyncContextStore.ts),
  so the 13 inline copies of tenantContext and requestMetaContext share one store.
- Module-level mutable state in heavily duplicated modules is limited to constant Sets and
  local WeakMaps (bodySizeLimitMiddleware guards are used only inside one copy); no split state found.
- Coverage gate logic (scripts/coverage-scope.ts): stale exemptions, never-loaded files and the
  exemption ratchet are handled; one exemption remains.
- Cast ratchet works as described for src/ (limits equal counts).
- `--isolate` runs of tests/unit/cli (616 pass), tests/unit/database (584 pass) and
  tests/integration (all failures are missing MySQL) are green.
- Pre-push hook covers static checks, tooling tests and export verification without services,
  and warns when Bun differs from `.bun-version`.
- Release workflow waits on main CI rather than rerunning it.
