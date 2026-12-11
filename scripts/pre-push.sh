#!/usr/bin/env sh
set -eu

# CI uses the version in .bun-version; a different local Bun is allowed (see engines.bun)
# but can explain results that differ from CI, so mention it without blocking.
pinned=$(tr -d ' \n' < .bun-version)
running=$(bun --version)
case "$running" in
  "${pinned%.x}"*) ;;
  *) echo "pre-push: Bun $running differs from .bun-version ($pinned) used by CI." >&2 ;;
esac

# Static checks need no services, so they always gate a push.
bun run validate:static

# Tests for the release, bump and tooling scripts need no services either and run in about
# a second, so a broken script fails here instead of minutes into CI's coverage run.
bun run test:tooling

# Build the core package and check that every declared export exists in the built JS,
# including the shared subpath shims (a few seconds). verify:framework repeats this in CI;
# catching it here saves a CI round trip for a type export without a runtime export.
# The build lists every entry it writes, so show its output only when it fails.
build_log=$(mktemp)
if ! bun run build:framework >"$build_log" 2>&1; then
  cat "$build_log" >&2
  rm -f "$build_log"
  exit 1
fi
rm -f "$build_log"
bun run verify:exports:built

# The full host suite needs Docker (Postgres, Redis and MySQL fixtures). Without it, say
# so plainly and leave that gate to CI instead of blocking the push or skipping silently.
if docker info >/dev/null 2>&1; then
  bun run validate:host
else
  echo "pre-push: Docker is not reachable; skipped validate:host. CI runs the full suite." >&2
fi
