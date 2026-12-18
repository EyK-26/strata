# fix71 group d progress

Branch `fix71/d`. Full per-item report (changes, tests, red controls, decisions) is kept by the lead
outside the repository; this file is the resumable summary.

| Item                                                                                                     | Status | Remaining |
| -------------------------------------------------------------------------------------------------------- | ------ | --------- |
| H4 / M1 bootstrap single module graph, packed identity check                                             | done   | none      |
| M2 / M23 self-contained declarations (bundler, nodenext, strict)                                         | done   | none      |
| L28 CLI .d.ts, Node "requires Bun" guard, optional passkeys peer, Bun type pins, create-strata changelog | done   | none      |
| M6 explicit file modes, readable Postgres init, Dockerfile under umask 0077                              | done   | none      |
| M3/M4 derived database names                                                                             | done   | none      |
| L23 create-strata inputs (warnings, extra positional, empty target)                                      | done   | none      |
| L19 formatted make:* output                                                                              | done   | none      |
| M12 seed boots the application                                                                           | done   | none      |
| M10 strata secrets:check, help limited to registered commands, docs                                      | done   | none      |
| M11 changelog UPGRADING lines removed, docs link check                                                   | done   | none      |
| M22 runtime metrics samples, docs-sample compile check                                                   | done   | none      |
| L24 METRICS_TOKEN wording                                                                                | done   | none      |

## Validation so far

- `bun run validate:static`: pass.
- `bun run test:tooling`: 534 pass, 0 fail.
- `CI=true bun scripts/related-tests.ts origin/main --run`: 1322 + 1719 pass, 0 fail.
- Coverage gate: passes (5938 pass, 0 fail; core 549 enforced files at 100%; CLI and starter at or above their floors).

## Red controls

Each regression test was run against the reverted fix and failed as expected. The failure
messages are recorded in the lead's report.

## Decisions (maintainer review)

- Bootstrap builds as one split graph; the shared shim scripts are removed.
- CLI exports: `types` / `bun` / throwing `default`.
- Dockerfile: root-owned source made readable with `chmod a+rX`; only `storage` is writable by `bun`.
- Database names are derived (never rejected); a `.git`-only directory counts as empty.
- The demo seed boots the application.
- `RunCliOptions.contracts` lets callers describe their own commands.
- `secrets:check` refuses non-production environments.
