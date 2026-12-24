# Strata: notes for coding agents

This checkout develops the Strata framework (a Laravel-inspired, multi-tenant TypeScript
framework on Bun; version in `.bun-version`). Framework code lives in `src/core` and
`src/bootstrap`; `src/framework/public-api.ts` is the root `@getstrata/core` export. The
core and bootstrap builds (`scripts/build-core.ts`, `scripts/build-bootstrap.ts`) render each
export from `src` and bundle it in one splitting build per package, so every module ships once.
The CLI ships `packages/strata-cli/cli.ts`, its own `src` TypeScript for Bun and declarations
built from it; starter and create-strata build the generator under `packages/strata-starter`.
Read each package’s manifest for its build and shipped files.
Product code belongs in a generated app, not here (see `README.md`, "Contributing").

## Validate

- `bun run validate:static`: types, format, lint, import boundaries, cast and
  ambient-env ratchets, docs links, versions.
- `bun run test:tooling`: release and tooling script tests, no services needed.
- `bun run verify:framework`: builds core and checks exports, shared and standalone
  subpaths, cold imports of the compiled package and optional peers.
- `bun run verify:bootstrap`: builds bootstrap and checks class identity (every class
  compared with `instanceof` and every exported error class has one definition).
- `bun run verify:packed` (after `bun run build:packages`): installs the packed core,
  bootstrap and CLI tarballs in a consumer outside the repository and checks declarations
  under bundler and nodenext with `skipLibCheck` off, one identity per export across all
  subpaths, declared dependencies, the Node.js runtime guard and the compiled docs samples.
- `bun run validate:focused`: build, static checks, affected tests and the generated
  Docker runtime. Start the same test services as for `validate:host`.
- `bun run test:related`: the unit, CLI and integration tests that import a file changed since
  `origin/main`, directly or not. Run it before opening a PR; integration tests are where a
  change to one entrypoint breaks another.
- `bun run validate:host` (Docker: `docker compose up -d postgres redis --wait`): the
  full suite with its required services and credentials. Do not assume missing
  services cause every test to skip.
- Coverage checks require 100% of lines and functions for non-exempt runtime files
  under `src/**/*.ts`. Pure type modules and declarations need no runtime row.
  CLI and starter runtime sources have separate per-file baselines in
  `scripts/coverage-baseline.ts`. Check measured changes with
  `bun scripts/assert-core-coverage.ts --report-baselines` and add tests for any gaps.
- Cast ratchet (`scripts/check-type-casts.ts`): the limits must equal the counts. Lower
  them when you remove casts; never raise them.
- Ambient-env ratchet (`scripts/check-ambient-env.ts`): counts ambient reads and
  calls that omit an environment argument in its configured source scope.
  Same rule: the limit equals the count.

The unit suite runs without database services. Keep service-backed tests under
`tests/integration`. The integration runner resets the fixture once for its process.
Coverage prepares each worker before starting isolated tests. Both set
`SKIP_FIXTURE_TEST_BOOTSTRAP=1` to avoid per-file resets. Direct isolated runs must
prepare their own fixtures. Coverage defaults to two workers. Set
`STRATA_TEST_WORKERS=1` to use only the configured fixture URLs. Additional
workers need Docker. See `tests/globalSetup.ts` and `scripts/test-workers.ts`.

Check that Postgres and Redis are up before a full run: a dead server turns the run into
hundreds of "Failed to connect" failures that hide real ones. Read a check's exit code;
never pipe a check through `grep` in the same command that commits.

## Standalone maintainer tools

- `bun scripts/audit-public-api-surface.ts` lists root exports without local
  imports.
- After building packages, `bun scripts/verify-starter-pairwise.ts --compile-only`
  exercises installed candidates. Omit the flag for full local service checks
  with disposable PostgreSQL and Redis.

## Package rules

`scripts/sync-package-subpaths.ts` owns the complete core/bootstrap subpath lists and
the package export maps. `scripts/core-shared-subpaths.ts` lists the core
entries that bootstrap reaches as external edges. Synchronize after changing that contract with
`bun scripts/sync-package-subpaths.ts`, build, and run export verification.
The package manifests are the published import maps. Regenerate their consumer
catalog with `bun scripts/generate-api-reference.ts`.

- Module state has exactly one owner across the root and every subpath: classes compared with
  `instanceof`, service tokens, symbols, WeakMaps and registries. That is why each package
  builds in one splitting graph; never bundle a subpath on its own. `scripts/verify-instanceof-identity.ts`
  and `scripts/verify-packed-packages.ts` enforce it.
- Published declarations are self-contained: no monorepo source paths, only declared
  dependencies and peers, and `.js` relative specifiers so nodenext consumers resolve them.
- Test identity-sensitive behaviour against the compiled package
  (`scripts/verify-core-cold-imports.ts`, `verify:packed`), not only through the repository's
  path aliases.

Framework implementation imports must follow the value/type edges in
`scripts/check-application-boundary.ts`; do not blanket-rewrite self-imports or
relative imports. Canonical public values, private `#strata-*` identities and
relative implementation helpers have different roles. Generated applications use
public package subpaths, never checkout paths; `scripts/check-module-imports.ts`
and the boundary checks enforce their respective scopes. Preserve approved edges
rather than expanding allowlists to suppress a failure.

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
    the app's defaults and the test's values. `check:ambient-env` counts both.
13. **Keep outcomes typed.** Decide a transport outcome (retry, record, quarantine) from a
    typed result, never with `instanceof` on what user code threw.
14. **Verify a message's identity before acting on what it says**, including its expiry and
    cancellation.
15. **When you replace a check, keep one test per input class it rejected.**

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
