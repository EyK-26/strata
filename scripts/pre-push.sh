#!/usr/bin/env sh
set -eu

# Git exports repository-local settings to hooks. Tests that create their own
# repositories must let Git discover each of those repositories instead.
if ! git_env_vars=$(git rev-parse --local-env-vars) || [ -z "$git_env_vars" ]; then
  echo "pre-push: unable to identify repository-local Git environment variables." >&2
  exit 1
fi
for git_var in $git_env_vars; do
  unset "$git_var"
done

# CI uses the version in .bun-version; a different local Bun is allowed (see engines.bun)
# but can explain results that differ from CI, so mention it without blocking.
pinned=$(tr -d ' \n' < .bun-version)
running=$(bun --version)
if [ "$running" != "$pinned" ]; then
  echo "pre-push: Bun $running differs from .bun-version ($pinned) used by CI." >&2
fi

# Everything here needs no services. The service-backed suites (integration, e2e, coverage)
# run in CI; run `bun run test:related` or `bun run validate:host` by hand when you want them
# before a push.
bun run validate:static

# The release, bump and tooling script tests run in about a second, so a broken script fails
# here before the slower steps.
bun run test:tooling

# Build every package, then check that each declared export exists in the built JS, including
# the shared subpath shims. Building all of them avoids a false failure from a dist/ left over
# by an older checkout. The builds list every entry they write, so show their output only when
# one fails.
build_log=$(mktemp)
if ! bun run build:packages >"$build_log" 2>&1; then
  cat "$build_log" >&2
  rm -f "$build_log"
  exit 1
fi
rm -f "$build_log"
bun run verify:exports:built

bun run unit
