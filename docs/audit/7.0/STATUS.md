# 7.0 implementation status (resume here)

- Plan: CONSOLIDATED.md (approved 2026-12-11 with all six decisions). Evidence: this folder.
- W0 (small independent fixes): PR EyK-26/strata#465 open from claude/loving-brahmagupta-w1th5i
  (commits 7e886340, a03540e3). Every review item applied (7: visible ASCII without `"`/`\`,
  1-200 chars). Suite: 4819 pass, 9 MySQL fail (no local MySQL); coverage gaps only the 7
  MySQL-only files. Waiting on CI and merge (maintainer reports CI).
- Test runs: unit/integration reset the fixture DB once (scripts/reset-test-fixture.ts) and set
  SKIP_FIXTURE_TEST_BOOTSTRAP=1; do the same for ad-hoc `bun test --isolate` runs.
- W1 (production predicate, secrets, config): not started in code. Design note: the guard
  infers auth from env; SEC-02 needs the auth composition (AppDefinition.auth) to declare the
  secrets it needs, so assertProductionSecrets can require TOKEN_HASH_PEPPER when accounts exist.
  Login limits: rateLimit.ts should use isProductionEnv; drop the APP_ENV 'local' injection in
  src/bootstrap/providers/config.ts:62-63. Split OPS-14 (config validation) into W1b if large.
- Then W2..W22 in the order of CONSOLIDATED.md.

## Working agreements (approved 2026-12-12)

- One workstream per fresh session; start from this file and CONSOLIDATED.md; update this
  file (and push audit-7.0) before the session ends.
- Implement the verifier-corrected fix from CONSOLIDATED.md; read only the files it touches.
- Tests: targeted files while coding; full isolated suite with coverage once before the PR,
  output to a file, read the summary only. Gates unchanged: regression test proven by revert,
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
