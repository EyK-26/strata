CREATE DATABASE strata_test;

-- Application login role for application request traffic.
-- Superuser remains for volume init, GRANT, and migrate.
-- Repeatable via ensurePostgresDatabaseAndAppRole() on an existing volume.
BEGIN;
DO $$
BEGIN
  LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'strata_app') THEN
    CREATE ROLE strata_app LOGIN PASSWORD 'dev-strata-app-change-me'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  ELSE
    ALTER ROLE strata_app WITH LOGIN PASSWORD 'dev-strata-app-change-me'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE strata_test TO strata_app;
GRANT CONNECT ON DATABASE strata_fixture_test TO strata_app;
GRANT USAGE, CREATE ON SCHEMA public TO strata_app;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO strata_app;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO strata_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO strata_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO strata_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO strata_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO strata_app;

COMMIT;
