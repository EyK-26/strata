# 7.0 implementation status (resume here)

- **Target architecture (user, 2026-12-12):** PostgreSQL only; native Bun Redis with Streams;
  React SSR standard frontend with API-only as the alternative; a substantially simplified
  application structure; no production consumers. No further work on SQLite, MySQL, Redis
  Lists, Eta, HTMX, the legacy SPA, hybrid modes or compatibility code scheduled for removal.
  **BACKLOG.md** reclassifies every outstanding finding (fix now, fix during refactoring,
  resolved by removal, verify after replacement) and replaces the W3-W22 order below. Its
  assumptions await confirmation.
- W1b merged as EyK-26/strata#470 (f3843004); the harness PR merged as EyK-26/strata#471
  (096ee805) after a rebase, with both `test:tooling` additions and the ambient limit at 82.

- Plan: CONSOLIDATED.md (approved 2026-12-11 with all six decisions). Evidence: this folder.
- W0: merged as EyK-26/strata#465 (e67bf692).
- W1a (SEC-01, HTTP-03/V01, DX-23, HTTP-08/V02, SEC-02, SEC-06, OPS-09): merged as
  EyK-26/strata#466 (630b6400). Not done from the review: AnyRouteFunction type tightening
  (design nit). Deferred: generator-written random .env (Bun auto-loads .env in e2e/verify runs).
- W2a + W2b: the user merged #468 into #467's branch with a merge commit (dba15363), then
  squash-merged #467 into main as bbbec61f. Verified: same tree as the reviewed stack apart from
  starter hashes; the two replay conflicts (renderDocumentation, providers/config) are resolved
  with both sides kept. Left from W2: optional pre-auth IP limiter; THROTTLE_MAX_BUCKETS env;
  SCIM throttle on the shared store and Redis failure isolation (-> W3).
- W1b (OPS-14, DX-06): draft PR EyK-26/strata#470 from claude/w1b-config (29b487b3). One schema
  per subsystem next to its reader; frameworkEnvSchema validated first in bootstrapApp; one
  EnvValidationError with every issue; values shown only for closed, non-secret shapes; no
  silent fallbacks; DB URL scheme must match the driver; starter drops DB_CONNECTION. 13 revert
  proofs + API-limit proof. Found: five sqlite starter tests ran on a file named after CI's
  Postgres APP_DATABASE_URL (fixed in the tests). Independent review running.
  Split out: W1c = DX-16 messages (unregistered model/job, migration name, route path, DB role)
  and pepper injection into the auth composition (deferred from W1a). Not in W1: removing
  process.env default parameters (W19); DX-07 pool settings (stays in its workstream).
- Cycle (approved 2026-12-12): targeted tests + revert proofs + fast checks locally; open a
  draft PR and subscribe to CI; review in parallel; ready for review when CI is green and the
  review is applied. No local full-suite runs unless stored formats change.
- Then W3..W22 in the order of CONSOLIDATED.md.

## Working agreements (approved 2026-12-12)

- Workstreams run one after another in the same session (user, 2026-12-12); a new session
  resumes from this file and CONSOLIDATED.md. Update this file (and push audit-7.0) after
  each workstream.
- Implement the verifier-corrected fix from CONSOLIDATED.md; read only the files it touches.
- Tests: targeted files while coding; CI runs the full suite on the draft PR (subscribed);
  run related integration files locally when stored formats change. Gates unchanged: regression test proven by revert,
  validate:static, test:tooling, verify:framework/bootstrap, coverage, independent review.
- Reviews scale with risk: S-sized PRs get a scoped review (diff + finding IDs + CLAUDE.md
  checklist, at most ~10 findings); W5, W7, W9, W13 keep the full adversarial review. Reviewers
  get code and IDs, never the implementer's conclusions.
- Should-fix review findings are fixed before the PR; trivial nits in the same commit; nits
  needing design go into CONSOLIDATED.md under their workstream.
- Cheaper models (Sonnet) may do mechanical tasks only (baseline regeneration, docs sweeps,
  first-pass reviews of S-sized PRs). Code quality is non-negotiable: design, implementation
  of non-trivial fixes and high-risk reviews stay on the strongest model.
- Parallel branches allowed: one branch per workstream, `claude/w<N>-<topic>` (for example
  `claude/w1-production-safety`), each with its own PR, built from main or stacked on the
  previous workstream's branch when it depends on it. W0 stays on
  claude/loving-brahmagupta-w1th5i.
- Keep tool output short (line limits, counts); `bunfig.measure.toml` is in .git/info/exclude
  (re-add it in a new container: `echo bunfig.measure.toml >> .git/info/exclude`).

## External review of merges up to #470

All 14 findings verified against the code; all confirmed.

| Id | Finding | Plan |
| --- | --- | --- |
| C1 | Array cache: a new tag joins a fill that started before its invalidation | Cache PR; test in the cross-driver loop |
| C2 | Redis flush applies the 32-tag limit; a scoped global flush doubles tags | Cache PR; put/flush tests at 15/16/17/32/33 |
| C3 | Redis bypass loader gets no signal, deadline, close or capacity | Cache PR; one `runLoader()` |
| Q1 | Streams cancellation and expiry act before handoff verification | Queue PR; admission matrix |
| Q2 | Quarantine inferred from `instanceof QueueHandoffError` on handler errors | Queue PR; typed outcome |
| Q3 | Quarantine CLI reads raw `process.env`, missing generated-app defaults | Queue PR; pure env merge from defineApp |
| Q4 | `COUNT_AND_DELETE` deletes while type-checking | Queue PR; two-pass script |
| F1 | Fixture scripts overwrite `APP_ENV`, ignore the skip flag, name check over the whole URL | Fixture PR; hostile-env tooling test |
| F2 | Token-only starters need an undocumented `SESSION_SECRET` in production | Starter PR; documented-env production boot per preset |
| F3 | Token hashing and other helpers read `process.env` | Ratchet in #471; removal in W19 |
| F4 | Dependabot `npm` ecosystem ignores `bun.lock` | Fixed in #471 |
| #470 | CI fix, config consistency, error identity, SQLite normalisation | Fixed in #470 |

Harness: #470 widens the identity and cold-import checks and adds `test:related`; #471 adds the ambient-env ratchet, the Dependabot test and six checklist rules.
