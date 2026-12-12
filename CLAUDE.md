# Strata: notes for coding agents

This checkout develops the Strata framework (a Laravel-inspired, multi-tenant TypeScript
framework on Bun; version in `.bun-version`). Framework code lives in `src/core` and
`src/bootstrap`; `src/framework/public-api.ts` is the root `@getstrata/core` export. The
publishable packages under `packages/` are built from `src` through their `entries/` shims.
Product code belongs in a generated app, not here (see `README.md`, "Contributing").

## Validate

- `bun run validate:static`: types, format, lint, import boundaries, cast and
  ambient-env ratchets, versions.
- `bun run test:tooling`: release and tooling script tests, no services needed.
- `bun run verify:framework` / `bun run verify:bootstrap`: build the packages and check
  exports, canonical modules, cold imports of the compiled package and class identity
  (every class compared with `instanceof` and every exported error class).
- `bun run test:related`: the unit, CLI and integration tests that import a file changed since
  `origin/main`, directly or not. Run it before opening a PR; integration tests are where a
  change to one entrypoint breaks another.
- `bun run validate:host` (Docker: `docker compose up -d postgres mysql redis --wait`): the
  full suite. Locally, tests whose services are missing are skipped with a reason; CI runs all.
- Coverage gate (`scripts/assert-core-coverage.ts`): 100% functions and lines for
  `src/core` and `src/bootstrap`.
- Cast ratchet (`scripts/check-type-casts.ts`): the limits must equal the counts. Lower
  them when you remove casts; never raise them.
- Ambient-env ratchet (`scripts/check-ambient-env.ts`): counts `process.env` reads in
  `src/core` and `src/bootstrap`, and calls that leave out an argument defaulting to it.
  Same rule: the limit equals the count.

Check that Postgres and Redis are up before a full run: a dead server turns the run into
hundreds of "Failed to connect" failures that hide real ones. Read a check's exit code;
never pipe a check through `grep` in the same command that commits.

## Package rules

Each bundled subpath carries its own copy of what it inlines. Lists live in
`scripts/core-shared-subpaths.ts`; run `bun scripts/sync-package-subpaths.ts` after
changing them.

- A class compared with `instanceof` across import paths (errors caught by another module,
  base classes, guards) must ship from one module: a shared shim of the root bundle or a
  canonical standalone subpath. `scripts/verify-instanceof-identity.ts` enforces this.
- A shared subpath re-exports the root, so everything it exports must be a root export.
- Test identity-sensitive behaviour against the compiled package
  (`scripts/verify-core-cold-imports.ts`), not only through the repository's path aliases.

## Change checklist

These come from defects that reviews found after merge. Go through them before handing a
change over.

1. **Follow every new failure to its end state.** A new throw on a queue, outbox or HTTP
   path must end handled, recorded, retried within a bound, quarantined or rejected, on
   every transport. For queue admission, add the case to
   `tests/integration/queueAdmissionFailures.integration.test.ts`.
2. **Cover every throwing step in an error boundary**, not just the obvious call: property
   reads, `structuredClone`, `JSON.parse`, resolver output normalisation.
3. **List the stored formats a change touches**: Redis queue messages and handoffs, cache
   keys and namespaces, `failed_job` and outbox rows, cookies, signed URLs and tokens,
   encrypted fields. Prove data written by the previous release still works. For queue
   storage, add a fixture with `scripts/capture-legacy-queue-messages.ts`; for a cache key
   layout change, move the cache namespace version.
4. **Keep namespaces disjoint by construction** (reserved prefixes), and extend
   `tests/unit/cacheNamespaceIsolation.test.ts` when adding one.
5. **Pin invariants with tests before refactoring**: frozen or detached copies, ordering,
   ownership. An invariant that exists only in code gets lost in a refactor.
6. **Read from one snapshot**: values used together at execution time come from the same
   snapshot, not one captured at registration and one read later.
7. **Make timer and race tests deterministic**; never rely on a real timeout racing I/O.
8. **Prove each regression test**: make it fail by temporarily reverting the fix, then
   restore the fix.
9. **Test the contract, not one implementation.** A rule for cache, queue, storage or
   worker behaviour goes in the loop over every driver or worker, so the next driver
   inherits the test.
10. **Test a wrapper at its inner limit.** Code that adds keys, prefixes or tags before
    calling a bounded API gets tests just below, at and above that limit, for each operation
    (write and flush alike).
11. **Run entrypoints as users do.** Boot production with only the variables the starter
    documents, and run package scripts and CLIs with a hostile environment (production
    `APP_ENV`, skip flags set, a database name that only looks safe).
12. **Read settings from the environment the caller passes.** Outside the boot entrypoint,
    never read `process.env` or call a helper that defaults to it: the live process lacks
    the app's defaults and the test's values. `check:ambient-env` counts both.
13. **Keep outcomes typed.** Decide a transport outcome (retry, record, quarantine) from a
    typed result, never with `instanceof` on what user code threw.
14. **Verify a message's identity before acting on what it says**, including its expiry and
    cancellation.
15. **When you replace a check, keep one test per input class it rejected.**

## Working agreements

- There are no external consumers yet, so breaking changes are acceptable when they
  apply best practice. Document each one in `docs/UPGRADING.md` under the upcoming major.
- Maintainers bump versions and changelogs (`bun run bump`); do not edit package
  versions or `CHANGELOG.md`.
- Do not poll CI or schedule checks; the maintainer reports CI results.
- A closed pull request is not a merged one. Before resetting a branch after a PR, check
  `gh api repos/EyK-26/strata/pulls/<n> --jq .merged`.
- `LEFTHOOK=0` skips the git hooks once you have run the checks yourself.
