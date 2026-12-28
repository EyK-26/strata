# Strata: notes for coding agents

This checkout develops the Strata framework (a Laravel-inspired, multi-tenant TypeScript
framework on Bun; version in `.bun-version`). Framework code lives in `src/core` and
`src/bootstrap`, the command line in `packages/strata-framework/cli`. They are published as
one package, `@getstrata/framework`, whose public paths are the files of
`packages/strata-framework/src`; `scripts/build-framework.ts` bundles it in one splitting
build, so every module ships once. `packages/create-strata` is the application generator.
Read each package’s manifest for its build and shipped files.
Product code belongs in a generated app, not here (see `README.md`, "Contributing").

## Validate

"Installed" means the published tarball in an application outside the repository; a test that runs
the checkout never says installed. A behaviour has one owning level: unit for pure logic,
integration for anything with a service, e2e only for an installed package, a real process or a
browser. A test enters where the product enters: a request, a command, a job, a public function.
Never assert the text of a source file or of an SQL statement; assert behaviour, or let the
compiler or linter refuse it.

- `bun run validate:static`: types, format, lint, import boundaries, the cast ratchet, docs
  links, versions.
- `bun run test:tooling`: release and tooling script tests, no services needed.
- `bun run verify:packed` (after `bun run build:packages`): installs the packed framework
  and create-strata tarballs in applications outside the repository, with each linker, with
  and without the optional peers. It checks every public path cold and in either order, one
  identity per export, that nothing else resolves, declarations under bundler and nodenext
  with `skipLibCheck` off, declared dependencies, the Node.js runtime guard, and that the
  docs samples and the contracts of `tests/types/published` compile.
- `bun run verify:generated-app:built` (after `bun run build:packages`, with the test services):
  the one matrix of generated applications. Each profile is installed on the packed framework,
  type-checked, booted and asked over HTTP. The script, `scripts/verify-starter-pairwise.ts`, stops
  after the type check with `--compile-only`.
- `bun run validate:focused`: build, static checks, affected tests and the generated
  Docker runtime. Start the same test services as for `validate:host`.
- `bun run test:related`: `bun test --changed=origin/main` over the unit, tooling and integration
  tests. Run it before opening a PR; integration tests are where a change to one entrypoint breaks
  another. It compares with the ref, not the merge base, and fails on an unknown ref. It needs the
  test services (`scripts/with-host-env.sh bun run test:related`).
- `bun run validate:host` (Docker: `docker compose up -d postgres redis --wait`): the
  full suite with its required services and credentials. Do not assume missing
  services cause every test to skip.
- Coverage checks require 100% of lines and functions for runtime files
  under `src/**/*.ts`. Pure type modules and declarations need no runtime row.
  CLI and starter runtime sources have separate per-file baselines in
  `scripts/coverage-baseline.ts`. Check measured changes with
  `bun scripts/assert-core-coverage.ts --report-baselines` and add tests for any gaps.
- Cast ratchet (`scripts/check-type-casts.ts`): the limits must equal the counts. Lower
  them when you remove casts; never raise them.

The unit suite runs without database services. Keep service-backed tests under
`tests/integration`. `bun run unit`, `integration`, `test:related` and the coverage run use
`STRATA_TEST_WORKERS` Bun test workers (default 4, `1` runs one file at a time) against one
PostgreSQL and one Redis: a test owns the databases, keys and ports it uses, so any test file
also runs on its own. The Compose PostgreSQL allows 300 connections and does not flush to disk.

Check that Postgres and Redis are up before a full run: a dead server turns the run into
hundreds of "Failed to connect" failures that hide real ones. Read a check's exit code;
never pipe a check through `grep` in the same command that commits.

## Package rules

The package manifest is the published import map: the public paths and no other, listed in
`tests/unit/publicSurface.test.ts`. Regenerate the consumer catalog with
`bun scripts/generate-api-reference.ts`.

- Module state has exactly one owner across the public paths and the command line: classes
  compared with `instanceof`, service tokens, symbols, WeakMaps and registries. That is why
  the package builds in one splitting graph; never bundle a path on its own.
  `scripts/verify-packed-packages.ts` enforces it.
- Published declarations are self-contained: no monorepo source paths, only declared
  dependencies and peers, and `.js` relative specifiers so nodenext consumers resolve them.
- Test identity-sensitive behaviour against the packed package (`verify:packed`), not only
  through the repository's path aliases.

Import relatively within a layer, and as `#core/`, `#bootstrap/` or `#cli/` only a layer
below: core, then bootstrap, then the command line and the public files, then create-strata.
Only core/database, core/workspace and core/events/outbox import `ormInternal`, `modelFacade`,
`modelMapper` and `tableQuery`, which bypass workspace scoping. `src` has no runtime import cycle.
Generated applications import public paths only, never checkout paths.
`scripts/check-module-imports.ts` enforces these.

## Change checklist

Check these invariants before handing a change over.

1. **Follow every new failure to its end state.** A new throw on a queue, outbox or HTTP
   path must end handled, recorded, retried within a bound, quarantined or rejected, on
   every transport. For queue admission, add the case to
   `tests/integration/queueAdmissionFailures.integration.test.ts`.
2. **Cover every throwing step in an error boundary**, not just the obvious call: property
   reads, `structuredClone`, `JSON.parse`, resolver output normalisation.
3. **Keep one stored format.** Redis queue messages and handoffs, cache keys and namespaces,
   `failed_job` and outbox rows, cookies, signed URLs and tokens, and encrypted fields each have
   one current shape. When you change one, replace its writer, reader and tests together. Data in
   any other shape is handled exactly like malformed input and is never misread. If old data could
   still parse, change its prefix or version tag (for cache keys, the namespace version) and keep
   no reader for the old one.
4. **Keep namespaces disjoint by construction** (reserved prefixes), and extend
   `tests/integration/cacheNamespaceIsolation.test.ts` when adding one.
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
    the app's defaults and the test's values. `eslint.config.mjs` lists the files that read it, and
    ESLint refuses a read in any other. No check finds a call that leaves the environment out.
13. **Keep outcomes typed.** Decide a transport outcome (retry, record, quarantine) from a
    typed result, never with `instanceof` on what user code threw.
14. **Verify a message's identity before acting on what it says.**
15. **When you replace a check, keep one test per input class it rejected.**
16. **A model test uses `defineModel({ table, fields })`.** A synthetic pool is only for a
    failure that PostgreSQL cannot be made to produce.

## Working agreements

- Strata has no users, deployed applications or stored data. Replace things outright: no aliases,
  deprecations, second names, readers for older formats, special errors for removed features or
  tests that something stays removed. Delete any you find in code you are changing. Key rotation
  is a feature, not an older format.
- Write no upgrade, migration or breaking-change notes. The topical guides describe current
  behavior only; keep them accurate for the contract an application author relies on.
- Maintainers bump versions and changelogs (`bun run bump`); do not edit package
  versions or `CHANGELOG.md`.
- Do not poll CI or schedule checks; the maintainer reports CI results.
- A closed pull request is not a merged one. Before resetting a branch after a PR, check
  `gh api repos/EyK-26/strata/pulls/<n> --jq .merged`.
- `LEFTHOOK=0` skips the git hooks once you have run the checks yourself.
