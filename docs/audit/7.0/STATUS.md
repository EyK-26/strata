# 7.0 implementation status (resume here)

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
