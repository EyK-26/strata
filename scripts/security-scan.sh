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
  'strata-(admin|member|scim)-test-token' \
  . ':!.env*' ':!scripts/security-scan.sh' ':!tests/' ':!src/domain/' \
  ':!src/bootstrap/secretsGuard.ts' ':!src/db/seeders/' ':!docs/'

rule 'Hard-coded bearer tokens outside test fixtures' \
  'Bearer strata-[a-z-]+' \
  '*.ts' '*.tsx' ':!tests/' ':!src/domain/'

rule 'The removed saml:email:name login stub' \
  "saml:[^\"'\\s]+:[^\"'\\s]+" \
  '*.ts' '*.tsx' ':!tests/'

rule 'Generated SCIM user queries without a tenant scope' \
  'SELECT id, name, email FROM users(?! WHERE)' \
  'packages/strata-starter/src/'

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi

echo "Security scan passed."
