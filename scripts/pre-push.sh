#!/usr/bin/env sh
set -eu

# Static checks need no services, so they always gate a push.
bun run validate:static

# The full host suite needs Docker (Postgres, Redis and MySQL fixtures). Without it, say
# so plainly and leave that gate to CI instead of blocking the push or skipping silently.
if docker info >/dev/null 2>&1; then
  bun run validate:host
else
  echo "pre-push: Docker is not reachable; skipped validate:host. CI runs the full suite." >&2
fi
