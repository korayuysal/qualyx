-- The login web and worker use: it reads and writes rows but owns no table in public, so it cannot turn off the
-- audit log's triggers, drop them or change audit rows. Migrations keep running as the owner. Rerun after every
-- migration (deploy.sh does) so new tables are granted. Needs the session setting qualyx.app_password.
DO $$
DECLARE
  pw text := current_setting('qualyx.app_password', true);
BEGIN
  IF pw IS NULL OR length(pw) < 16 THEN
    RAISE EXCEPTION 'qualyx.app_password must be set to at least 16 characters';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qualyx_app') THEN
    EXECUTE format('CREATE ROLE qualyx_app LOGIN PASSWORD %L', pw);
  ELSE
    EXECUTE format('ALTER ROLE qualyx_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', pw);
  END IF;
  -- CREATE: pg-boss runs CREATE SCHEMA IF NOT EXISTS on start. New schemas would be its own; it still owns nothing in public.
  EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO qualyx_app', current_database());
END $$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO qualyx_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO qualyx_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO qualyx_app;
-- Audit rows are only added; old ones are deleted by retention (the guard trigger enforces both).
REVOKE UPDATE, TRUNCATE ON audit_events FROM qualyx_app;
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON schema_migrations FROM qualyx_app;
  END IF;
END $$;

-- pg-boss manages its own schema (it creates tables per queue and migrates itself), so qualyx_app owns that one.
-- "pgboss" holds pg-boss 10's old jobs; version 12 uses "pgboss_v12".
CREATE SCHEMA IF NOT EXISTS pgboss;
ALTER SCHEMA pgboss OWNER TO qualyx_app;
CREATE SCHEMA IF NOT EXISTS pgboss_v12;
ALTER SCHEMA pgboss_v12 OWNER TO qualyx_app;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS name FROM pg_class c
    WHERE c.relnamespace IN ('pgboss'::regnamespace, 'pgboss_v12'::regnamespace) AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i') AND c.relkind = 'S')
  LOOP
    EXECUTE format('ALTER TABLE %s OWNER TO qualyx_app', r.name);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS name FROM pg_proc p WHERE p.pronamespace IN ('pgboss'::regnamespace, 'pgboss_v12'::regnamespace) LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO qualyx_app', r.name);
  END LOOP;
  FOR r IN
    SELECT t.oid::regtype AS name FROM pg_type t
    WHERE t.typnamespace IN ('pgboss'::regnamespace, 'pgboss_v12'::regnamespace) AND t.typtype IN ('e', 'd', 'c') AND t.typrelid = 0
  LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO qualyx_app', r.name);
  END LOOP;
END $$;
