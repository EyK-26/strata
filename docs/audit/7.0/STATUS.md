# 7.0 implementation status (resume here)

- Plan: CONSOLIDATED.md (approved 2026-12-11 with all six decisions). Evidence: this folder.
- W0: merged as EyK-26/strata#465 (e67bf692).
- W1 split. W1a (SEC-01, HTTP-03/V01, DX-23, HTTP-08/V02, SEC-02, SEC-06, OPS-09): PR
  EyK-26/strata#466 from claude/w1-production-safety, ready for review at 1422685e (CI green).
  Review applied in 83dca82f (both blockers fixed; 8 revert proofs). Not done from the review:
  AnyRouteFunction type tightening (design nit). Deferred: generator-written random .env (Bun auto-loads
  .env in e2e/verify runs) and pepper injection into the auth composition (-> W1b).
  W1b (OPS-14 config validation, DX-16, DX-06): not started; overlaps W1a files, start after
  W1a merges.
- Cycle (approved 2026-12-12): targeted tests + revert proofs + fast checks locally; open a
  draft PR and subscribe to CI; review in parallel; ready for review when CI is green and the
  review is applied. No local full-suite runs unless stored formats change.
- W2a (HTTP-01, HTTP-04, OPS-08/HTTP-10/PERF-05): PR EyK-26/strata#467 from
  claude/w2-request-throttling, ready for review at 30e17be8 (CI green); review applied (scratchpad
  w2/review-W2a.md; SCIM store and Redis isolation moved to W3). 18 revert proofs. Not done: optional
  pre-auth IP limiter; a THROTTLE_MAX_BUCKETS env (memoryThrottle is a response-policy
  option only).
- W2b (HTTP-11): draft PR EyK-26/strata#468 from claude/w2b-proxy-trust, stacked on #467
  (base claude/w2-request-throttling). f90b3a62 + review fixes 1c2321c7 (scratchpad
  w2/review-W2b.md: no blockers; host trust is a separate TRUST_FORWARDED_HOST opt-in, /0
  rejected, UPGRADING completed). 14 revert proofs; fast checks green. Next: ready for review
  once CI is green. Left: proxyTrust kept in config policy (boot validation); internal App
  class opens the server without env (unpublished).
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
