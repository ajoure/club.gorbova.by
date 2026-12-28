CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE ROLE fixture_default_executor;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO fixture_default_executor;
CREATE SCHEMA auth;
CREATE SCHEMA cron;
CREATE TABLE auth.users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 recovery_token text, encrypted_password text NOT NULL DEFAULT 'fixture-password',
 confirmation_token text DEFAULT 'fixture-confirmation',
 reauthentication_token text DEFAULT 'fixture-reauthentication',
 email_change_token_current text DEFAULT 'fixture-current',
 email_change_token_new text DEFAULT 'fixture-new'
);
CREATE TABLE auth.sessions (user_id uuid REFERENCES auth.users, marker text);
CREATE TABLE auth.one_time_tokens (user_id uuid REFERENCES auth.users, token_type text, token_hash text);
CREATE TABLE public.roles (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE);
CREATE TABLE public.user_roles_v2 (user_id uuid REFERENCES auth.users, role_id uuid REFERENCES public.roles, UNIQUE(user_id,role_id));
CREATE TABLE public.audit_logs (actor_type text CHECK(actor_type IN ('system','user')), action text, entity_type text, meta jsonb);
ALTER TABLE public.user_roles_v2 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
-- Scheduler contract fixture only; function DML runs on native PostgreSQL.
-- Actual pg_cron execution is verified separately in the managed environment.
CREATE TABLE cron.job (jobid bigserial PRIMARY KEY, jobname text, schedule text, command text, username text, database text, active boolean);
CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS $$
 INSERT INTO cron.job(jobname,schedule,command,username,database,active)
 VALUES($1,$2,$3,current_user,current_database(),true) RETURNING jobid;
$$;
CREATE TABLE public.fixture_users AS
 SELECT id, row_number() over () AS n FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,4)) s;
INSERT INTO auth.users(id,recovery_token) SELECT id, CASE n WHEN 3 THEN '' WHEN 4 THEN NULL ELSE 'fixture-recovery' END FROM fixture_users;
INSERT INTO auth.sessions SELECT id,'fixture-session' FROM fixture_users;
INSERT INTO roles(code) VALUES('super_admin'),('user');
INSERT INTO user_roles_v2 SELECT f.id,r.id FROM fixture_users f CROSS JOIN roles r WHERE r.code=CASE WHEN f.n IN (1,3,4) THEN 'super_admin' ELSE 'user' END;
INSERT INTO auth.one_time_tokens SELECT id,'recovery','fixture-token' FROM fixture_users;
CREATE TABLE public.fixture_snapshot AS SELECT * FROM auth.users;
