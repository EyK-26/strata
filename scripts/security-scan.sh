#!/usr/bin/env sh
# Repository secret and pattern scan. Each rule is a Perl-compatible `git grep` over tracked
# files; a match outside the rule's allowed paths fails the scan.
set -eu

cd "$(dirname "$0")/.."
FAILED=0

# rule <description> <pattern> <pathspec>...
rule() {
  description=$1
  pattern=$2
  shift 2
  if matches=$(git grep --untracked -nP -e "$pattern" -- "$@"); then
    echo "$description:" >&2
    echo "$matches" >&2
    FAILED=1
  fi
}

rule 'Default published test credential literals outside approved paths' \
  'strata-scim-test-token' \
  . ':!scripts/security-scan.sh' ':!scripts/with-host-env.sh' ':!tests/' \
  ':!src/bootstrap/secretsGuard.ts' ':!docs/'

rule 'Hard-coded bearer tokens outside test fixtures' \
  'Bearer strata-[a-z-]+' \
  '*.ts' '*.tsx' ':!tests/'

rule 'Generated SCIM user queries without a workspace scope' \
  'SELECT id, name, email FROM users(?! WHERE)' \
  'packages/create-strata/src/'

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi

echo "Security scan passed."
