-- Roles the Supabase platform's own migrations assume exist.
--
-- The migrations in supabase/migrations are written for a Supabase project,
-- where `anon`, `authenticated` and `service_role` are created by the platform
-- before any migration runs. A plain Postgres server has none of them, and 25
-- of the 49 migrations fail on the first GRANT without them, which would hide
-- the schema from the oracle. Creating the roles is the smallest honest prelude:
-- it adds no tables, columns or functions of its own.
--
-- Idempotent so a re-run against a fresh database is the same run.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'authenticator', 'supabase_admin']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', role_name);
    END IF;
  END LOOP;
END
$$;
