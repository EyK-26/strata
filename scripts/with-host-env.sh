#!/usr/bin/env sh
set -eu

# Superuser MIGRATION_DATABASE_URL is for CREATE ROLE / CREATE DATABASE / GRANT / migrate / migrate:fresh DROP.
# Generated HTTP fixtures use restricted APP_DATABASE_URL credentials (strata_app, NOSUPERUSER NOBYPASSRLS).
# strata_test remains a local credential-source name; tests and acceptance create owned databases.
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-dev-postgres-change-me}"
export STRATA_APP_PASSWORD="${STRATA_APP_PASSWORD:-dev-strata-app-change-me}"
# A database URL the caller leaves out names the server of the one given; with neither, Compose's.
database_server="${MIGRATION_DATABASE_URL:-${APP_DATABASE_URL:-postgresql://localhost:54329/strata_test}}"
database_server="${database_server#*://}"
database_server="${database_server##*@}"
export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL:-postgresql://postgres:${POSTGRES_PASSWORD}@${database_server}}"
export APP_DATABASE_URL="${APP_DATABASE_URL:-postgresql://strata_app:${STRATA_APP_PASSWORD}@${database_server}}"
unset database_server
export REDIS_URL="${REDIS_URL:-redis://:dev-redis-change-me@localhost:6379}"
export PORT="${PORT:-3000}"
# An unset APP_ENV means production; host checks run as tests.
export APP_ENV="${APP_ENV:-test}"
# Use the CI SCIM fixture in host test environments. Leave credentials to the caller
# for workspace-only SCIM and when either environment selects a deployment.
case "${APP_ENV}:${NODE_ENV:-}" in
  test:|test:test|test:development|testing:|testing:test|testing:development|ci:|ci:test|ci:development)
    if [ -z "${SCIM_WORKSPACE_TOKENS:-}" ] && [ -z "${SCIM_BEARER_TOKEN+x}" ]; then
      SCIM_BEARER_TOKEN=strata-scim-test-token
      export SCIM_BEARER_TOKEN
    fi
    ;;
esac
export CACHE_DRIVER="${CACHE_DRIVER:-redis}"
export QUEUE_DRIVER="${QUEUE_DRIVER:-sync}"
# Host tests have no SMTP server; log unless the caller configured another transport.
export MAIL_DRIVER="${MAIL_DRIVER:-log}"
export APP_KEY_PREFIX="${APP_KEY_PREFIX:-strata}"
export APP_NAME="${APP_NAME:-Strata}"
# Local test-only cookie secret; generated acceptance owns its runtime configuration.
export SESSION_SECRET="${SESSION_SECRET:-dev-session-secret-change-me-please-32ch}"
export TOKEN_HASH_PEPPER="${TOKEN_HASH_PEPPER:-dev-token-pepper-change-me-please-32ch}"

exec "$@"
