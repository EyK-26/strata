# 7.0 implementation status (resume here)

- Plan: CONSOLIDATED.md (approved 2026-12-11 with all six decisions). Evidence: this folder.
- W0 (small independent fixes): commit 7e886340 pushed to claude/loving-brahmagupta-w1th5i.
  Suite clean except 9 MySQL tests (no local MySQL); coverage gaps only the 7 MySQL-only files.
  NEXT: independent review of the W0 diff (fd925219..7e886340) was running when the session
  stopped; rerun it (fresh reviewer, give diff + finding IDs, CLAUDE.md checklist), apply
  confirmed fixes, then open the PR (one PR at a time from that branch).
- W1 (production predicate, secrets, config): not started in code. Design note: the guard
  infers auth from env; SEC-02 needs the auth composition (AppDefinition.auth) to declare the
  secrets it needs, so assertProductionSecrets can require TOKEN_HASH_PEPPER when accounts exist.
  Login limits: rateLimit.ts should use isProductionEnv; drop the APP_ENV 'local' injection in
  src/bootstrap/providers/config.ts:62-63. Split OPS-14 (config validation) into W1b if large.
- Then W2..W22 in the order of CONSOLIDATED.md.
