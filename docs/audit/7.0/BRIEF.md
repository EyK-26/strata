# Audit brief (shared by every auditor)

## Goal
Strata (`/home/user/strata`) is a Laravel-inspired, multi-tenant TypeScript framework on Bun.
The next major release (7.0) should make it production ready, developer friendly and
performant for mid-size to very large applications. Breaking changes are acceptable when they
apply best practice. We are building the list of everything to fix or clean up in that
release. Each item needs evidence and a proof; a plan comes later.

Judge the code against:
- **Correctness and safety:** bugs, data loss, security holes, failure paths that leave work
  stuck, retried forever or unrecorded (see CLAUDE.md "Change checklist").
- **SOLID and best practice, without exception:** single responsibility, open/closed,
  Liskov substitution (drivers and implementations honour their interfaces), interface
  segregation, dependency inversion. Flag god modules, leaky abstractions, hidden global
  state, duplicated mechanisms and inconsistent contracts between implementations.
- **Simplicity:** code, configuration or API surface that is more complex than the problem
  needs. Prefer one obvious way to do a thing. Flag dead code and features that do not pay for
  themselves.
- **Developer experience:** clear errors, sensible defaults, discoverable APIs, accurate docs
  and types, a short path from `strata new` to a working app.
- **Performance at scale:** hot-path cost, N+1 queries, unbounded memory or result sets,
  missing pagination or streaming, lock contention, startup and import time, package size.

## Rules
1. **Read-only on the repository.** Do not edit, format, build into, commit or push anything
   under /home/user/strata. Do not run `bun fmt`, `build:*`, `verify:*`,
   `sync-package-subpaths`, `migrate:fresh` or anything else that writes into the repo or
   resets shared state. If you need built packages, create a git worktree under your own audit
   folder (`git -C /home/user/strata worktree add --detach <dir> HEAD`, then
   `ln -s /home/user/strata/node_modules <dir>/node_modules`), work there and remove it at the
   end with `git -C /home/user/strata worktree remove --force <dir>`.
2. **Your own folder.** Put scripts and scratch files in
   `/tmp/claude-0/s/584444167283/scratchpad/audit/<your-area>/`. Import framework code by
   absolute path (`/home/user/strata/src/...`) from scripts there.
3. **Shared services.** Postgres (localhost:5432, user postgres, password pw) and Redis
   (localhost:6379) are shared with other auditors running at the same time.
   - Use Redis keys under `strata:audit:<your-area>:` only, and delete them afterwards. Never
     FLUSHDB/FLUSHALL.
   - For Postgres, create your own database (`createdb -h localhost -U postgres
     audit_<your_area>` with `PGPASSWORD=pw`) and drop it afterwards. Never drop or reset the
     existing databases or schemas. SQLite in your folder is fine.
   - Run existing repo tests with
     `/tmp/claude-0/s/584444167283/scratchpad/ci-env.sh bun test --isolate <file>` from
     /home/user/strata. Never run the whole suite. If a test fails, rerun it alone before
     believing it: another auditor may have disturbed shared state.
4. **Proof standard.** For each finding give either a command you ran and its trimmed output
   (a throwaway script or test in your folder that demonstrates the defect), or, when a run is
   impractical, the complete code path you traced with file:line for each step, marked
   "by reading". No hypotheticals without a code path. If the docs declare a deliberate
   boundary, it is only a finding when it blocks a real production need; then label it
   "design gap".
5. **Out of scope** (already covered): the Redis queue workers and quarantine, the queue
   admission rules, and the outbox findings listed in
   `/tmp/claude-0/s/584444167283/scratchpad/audit/LEDGER.md`. Read the ledger and do not
   re-report its items.
6. **Severity:** critical (data loss, security breach or outage in normal use), high (wrong
   behaviour or a serious performance cliff likely at scale, or a major DX blocker), medium
   (edge-case bug, notable friction, moderate cost), low (minor).

## Report
Write the full report to
`/tmp/claude-0/s/584444167283/scratchpad/audit/findings/<your-area>.md`, ranked by severity,
up to about 25 findings, one block each:

```
### <AREA>-NN <short title>
- Severity: critical|high|medium|low   Category: bug|security|performance|DX|SOLID|simplicity|docs
- Evidence: file:line (and any other locations)
- Proof: command + trimmed output, or the traced path ("by reading")
- Impact: what goes wrong for a mid-size to very large application
- Simplest fix: the smallest change that applies best practice; note if it is breaking
- Effort: S (hours) | M (a day or two) | L (more)
```

End the file with a short "Checked and sound" list so we know what you covered. Then reply
with a summary of at most 300 words: counts by severity, the top five items in one line each,
and anything you could not check.
