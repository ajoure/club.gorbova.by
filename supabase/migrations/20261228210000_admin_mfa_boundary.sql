-- Stage B. No user is enabled by this migration.
BEGIN;
CREATE SCHEMA IF NOT EXISTS private;
CREATE TABLE private.admin_mfa_requirement (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  required boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE private.admin_mfa_trusted_factor (
  factor_id uuid PRIMARY KEY REFERENCES auth.mfa_factors(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  approved_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON private.admin_mfa_trusted_factor(user_id);
CREATE TABLE private.admin_mfa_control_audit (
  at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL,
  user_id uuid NOT NULL,
  factor_id uuid,
  required boolean
);
ALTER TABLE private.admin_mfa_requirement ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.admin_mfa_trusted_factor ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.admin_mfa_control_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.admin_mfa_requirement,private.admin_mfa_trusted_factor,private.admin_mfa_control_audit FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.admin_mfa_actor_allowed() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_user uuid := auth.uid(); v_session uuid; v_claims jsonb := auth.jwt();
BEGIN
  -- Machine membership/cron queries preserve their pre-existing contract.
  -- Edge entry guards bind human requests before service-role work.
  IF coalesce(auth.role(),'') <> 'authenticated' THEN RETURN true; END IF;
  IF v_user IS NULL THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM private.admin_mfa_requirement q
    WHERE q.user_id=v_user AND q.required)
    OR NOT EXISTS (SELECT 1 FROM public.user_roles_v2 ur JOIN public.roles r ON r.id=ur.role_id
      WHERE ur.user_id=v_user AND r.code='super_admin') THEN RETURN true; END IF;
  IF coalesce(v_claims->>'aal','') <> 'aal2' THEN RETURN false; END IF;
  BEGIN v_session := nullif(v_claims->>'session_id','')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN RETURN false; END;
  RETURN EXISTS (
    SELECT 1 FROM auth.sessions s
    JOIN auth.mfa_factors f ON f.id=s.factor_id AND f.user_id=s.user_id
    JOIN private.admin_mfa_trusted_factor t ON t.factor_id=f.id AND t.user_id=f.user_id
    WHERE s.id=v_session AND s.user_id=v_user AND s.aal::text='aal2'
      AND (s.not_after IS NULL OR s.not_after>now())
      AND f.status::text='verified' AND f.factor_type::text='totp'
  );
END $$;
REVOKE ALL ON FUNCTION private.admin_mfa_actor_allowed() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.admin_mfa_allowed() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
 SELECT private.admin_mfa_actor_allowed()
$$;
REVOKE ALL ON FUNCTION public.admin_mfa_allowed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_mfa_allowed() TO anon,authenticated,service_role;

CREATE FUNCTION public.admin_mfa_status() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
 SELECT jsonb_build_object('required', EXISTS (
   SELECT 1 FROM private.admin_mfa_requirement q
   JOIN public.user_roles_v2 ur ON ur.user_id=q.user_id
   JOIN public.roles r ON r.id=ur.role_id
   WHERE q.user_id=auth.uid() AND q.required AND r.code='super_admin'),
   'allowed',private.admin_mfa_actor_allowed(),
   'recovery', EXISTS(SELECT 1 FROM private.admin_mfa_requirement q
     JOIN public.user_roles_v2 ur ON ur.user_id=q.user_id
     JOIN public.roles r ON r.id=ur.role_id
     WHERE q.user_id=auth.uid() AND NOT q.required AND r.code='super_admin'))
$$;
REVOKE ALL ON FUNCTION public.admin_mfa_status() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.admin_mfa_status() TO anon,authenticated,service_role;

-- Restricted operator controls: never expose a self-approval RPC or accept
-- user/session/factor identities supplied by a browser as approval evidence.
CREATE FUNCTION private.admin_mfa_approve_factor(p_user uuid,p_factor uuid) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM auth.mfa_factors WHERE id=p_factor AND user_id=p_user
    AND status::text='verified' AND factor_type::text='totp') THEN
    RAISE EXCEPTION 'Verified TOTP factor required'; END IF;
  INSERT INTO private.admin_mfa_trusted_factor(factor_id,user_id) VALUES(p_factor,p_user)
    ON CONFLICT(factor_id) DO NOTHING;
  INSERT INTO private.admin_mfa_control_audit(action,user_id,factor_id) VALUES('approve',p_user,p_factor);
END $$;
CREATE FUNCTION private.admin_mfa_set_required(p_user uuid,p_required boolean) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF p_required IS NULL THEN RAISE EXCEPTION 'Explicit state required'; END IF;
  IF p_required AND (
    NOT EXISTS(SELECT 1 FROM public.user_roles_v2 ur JOIN public.roles r ON r.id=ur.role_id
      WHERE ur.user_id=p_user AND r.code='super_admin') OR
    NOT EXISTS(SELECT 1 FROM private.admin_mfa_trusted_factor t JOIN auth.mfa_factors f ON f.id=t.factor_id
      WHERE t.user_id=p_user AND f.user_id=p_user AND f.status::text='verified' AND f.factor_type::text='totp')) THEN
    RAISE EXCEPTION 'Verified trusted TOTP and canonical role required'; END IF;
  INSERT INTO private.admin_mfa_requirement(user_id,required) VALUES(p_user,p_required)
    ON CONFLICT(user_id) DO UPDATE SET required=EXCLUDED.required,updated_at=now();
  INSERT INTO private.admin_mfa_control_audit(action,user_id,required) VALUES('require',p_user,p_required);
END $$;
REVOKE ALL ON FUNCTION private.admin_mfa_approve_factor(uuid,uuid),private.admin_mfa_set_required(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- SECURITY DEFINER RPCs/views must be gated before entering their bodies.
-- Stop instead of overwriting an unrelated existing request hook.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles r,unnest(r.rolconfig) c WHERE r.rolname='authenticator'
   AND c LIKE 'pgrst.db_pre_request=%') THEN RAISE EXCEPTION 'Existing pre-request hook: review and chain explicitly'; END IF;
END $$;
CREATE FUNCTION public.admin_mfa_pre_request() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
 IF current_setting('request.path',true)='/rpc/admin_mfa_status' THEN RETURN; END IF;
 IF NOT private.admin_mfa_actor_allowed() THEN
   RAISE EXCEPTION USING errcode='42501',message='Trusted second factor required'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.admin_mfa_pre_request() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_mfa_pre_request() TO anon,authenticated,service_role;
ALTER ROLE authenticator SET pgrst.db_pre_request='public.admin_mfa_pre_request';
NOTIFY pgrst,'reload config';

-- This condition is restrictive (AND), never another permissive OR policy.
-- Apply to every current RLS table, including tables with direct role reads.
DO $$ DECLARE t record; BEGIN
 FOR t IN SELECT n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE (n.nspname='public' OR n.nspname='storage' AND c.relname='objects')
   AND c.relkind IN ('r','p') AND c.relrowsecurity
 LOOP
   EXECUTE format('CREATE POLICY admin_mfa_boundary ON %I.%I AS RESTRICTIVE FOR ALL TO authenticated USING ((SELECT public.admin_mfa_allowed())) WITH CHECK ((SELECT public.admin_mfa_allowed()))',t.nspname,t.relname);
 END LOOP;
END $$;
-- GraphQL is currently disabled; do not silently introduce an ungated API.
DO $$ BEGIN IF EXISTS(SELECT 1 FROM pg_extension WHERE extname='pg_graphql') THEN
 RAISE EXCEPTION 'GraphQL requires an explicit MFA entry boundary'; END IF; END $$;
-- Central helper replacements from verified source definitions.

DO $guard$ BEGIN IF md5(pg_get_functiondef('public.has_admin_resource_access(uuid,text,text,text)'::regprocedure)) <> '126ad76b9a0cecc94a7d150633e8a7ca' THEN RAISE EXCEPTION 'Role helper source drift'; END IF; END $guard$;
CREATE OR REPLACE FUNCTION public.has_admin_resource_access(_user_id uuid, _section_code text, _resource_code text, _min_level text DEFAULT 'view'::text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT public.admin_mfa_allowed() AND coalesce(max(CASE access.access_level
    WHEN 'manage' THEN 3
    WHEN 'edit' THEN 2
    WHEN 'view' THEN 1
    ELSE 0
  END), 0) >= CASE lower(coalesce(_min_level, 'view'))
    WHEN 'manage' THEN 3
    WHEN 'edit' THEN 2
    WHEN 'view' THEN 1
    WHEN 'none' THEN 0
    ELSE 999
  END
  FROM public.get_admin_access(_user_id) access
  WHERE access.section_code = _section_code
    AND access.resource_code = _resource_code
$function$;

DO $guard$ BEGIN IF md5(pg_get_functiondef('public.has_admin_section_access(uuid,text,text)'::regprocedure)) <> '3cb0c578bdc28cef0b21b9fec0b13fa6' THEN RAISE EXCEPTION 'Role helper source drift'; END IF; END $guard$;
CREATE OR REPLACE FUNCTION public.has_admin_section_access(_user_id uuid, _section_code text, _min_level text DEFAULT 'view'::text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_min_rank integer;
  v_actual_rank integer;
BEGIN
  IF NOT public.admin_mfa_allowed() THEN RETURN false; END IF;
  IF _user_id IS NULL OR NULLIF(btrim(_section_code), '') IS NULL THEN
    RETURN false;
  END IF;

  -- Canonical RBAC v2 roles, not legacy public.user_roles/app_role.
  IF public.has_role_v2(_user_id, 'super_admin')
     OR public.has_role_v2(_user_id, 'admin') THEN
    RETURN true;
  END IF;

  v_min_rank := CASE lower(coalesce(_min_level, 'view'))
    WHEN 'manage' THEN 3
    WHEN 'edit' THEN 2
    WHEN 'view' THEN 1
    WHEN 'none' THEN 0
    ELSE NULL
  END;

  IF v_min_rank IS NULL THEN
    RETURN false;
  END IF;

  SELECT max(CASE a.access_level
    WHEN 'manage' THEN 3
    WHEN 'edit' THEN 2
    WHEN 'view' THEN 1
    ELSE 0
  END)
  INTO v_actual_rank
  FROM public.get_admin_access(_user_id) a
  WHERE a.section_code = _section_code
    AND a.resource_code IS NULL;

  RETURN coalesce(v_actual_rank, 0) >= v_min_rank;
END;
$function$;

DO $guard$ BEGIN IF md5(pg_get_functiondef('public.has_permission(uuid,text)'::regprocedure)) <> 'd282674944056dc4a4daa529a92f9ed9' THEN RAISE EXCEPTION 'Role helper source drift'; END IF; END $guard$;
CREATE OR REPLACE FUNCTION public.has_permission(_user_id uuid, _permission_code text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_category text;
  v_action text;
  v_section text;
  v_level text;
BEGIN
  IF NOT public.admin_mfa_allowed() THEN RETURN false; END IF;
  IF _user_id IS NULL THEN RETURN false; END IF;

  IF EXISTS (
    SELECT 1
    FROM public.user_roles_v2 ur
    JOIN public.role_permissions rp ON rp.role_id = ur.role_id
    JOIN public.permissions p ON p.id = rp.permission_id
    WHERE ur.user_id = _user_id AND p.code = _permission_code
  ) THEN
    RETURN true;
  END IF;

  v_category := split_part(_permission_code, '.', 1);
  v_action := (string_to_array(_permission_code, '.'))[
    array_length(string_to_array(_permission_code, '.'), 1)
  ];

  v_section := CASE v_category
    WHEN 'users' THEN 'contacts'
    WHEN 'contacts' THEN 'contacts'
    WHEN 'companies' THEN 'companies'
    WHEN 'deals' THEN 'deals'
    WHEN 'tasks' THEN 'deals'
    WHEN 'payments' THEN 'payments'
    WHEN 'subscriptions' THEN 'payments'
    WHEN 'entitlements' THEN 'payments'
    WHEN 'forms' THEN 'forms-hub'
    WHEN 'referrals' THEN 'referrals'
    WHEN 'support' THEN 'support'
    WHEN 'telegram' THEN 'communication'
    WHEN 'communication' THEN 'communication'
    WHEN 'integrations' THEN 'integrations'
    WHEN 'news' THEN 'editorial'
    WHEN 'editorial' THEN 'editorial'
    WHEN 'content' THEN 'editorial'
    WHEN 'roles' THEN 'roles'
    WHEN 'admins' THEN 'roles'
    WHEN 'audit' THEN 'roles'
    WHEN 'products' THEN 'products'
    WHEN 'executors' THEN 'documents'
    WHEN 'documents' THEN 'documents'
    WHEN 'training' THEN 'training'
    WHEN 'consents' THEN 'consents'
    WHEN 'sites' THEN 'sites'
    WHEN 'marketing' THEN 'marketing'
    WHEN 'ai' THEN 'ai'
    WHEN 'sections' THEN 'sections'
    WHEN 'legislation' THEN 'legislation'
    WHEN 'live-events' THEN 'live-events'
    WHEN 'calls' THEN 'calls'
    ELSE NULL
  END;

  -- Club administration is an independent section. Keep generic Telegram
  -- communication permissions intact, but route the legacy club action codes
  -- through the explicit club-members grant used by the page and Edge Function.
  IF _permission_code LIKE 'telegram.clubs.%' THEN
    v_section := 'club-members';
  END IF;

  v_level := CASE
    WHEN _permission_code = 'support.manage' THEN 'edit'
    WHEN v_action IN ('view', 'read') THEN 'view'
    WHEN v_action IN ('create', 'edit', 'update') THEN 'edit'
    WHEN v_action IN ('manage', 'delete', 'block', 'reset_password', 'impersonate', 'publish') THEN 'manage'
    ELSE NULL
  END;

  IF v_section IS NULL OR v_level IS NULL THEN RETURN false; END IF;
  RETURN public.has_admin_section_access(_user_id, v_section, v_level);
END;
$function$;

DO $guard$ BEGIN IF md5(pg_get_functiondef('public.has_role(uuid,app_role)'::regprocedure)) <> '4bb02c6672f63ba5fdc967f037dde775' THEN RAISE EXCEPTION 'Role helper source drift'; END IF; END $guard$;
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role app_role)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT public.admin_mfa_allowed() AND public.has_role_v2(
    _user_id,
    CASE _role::text
      WHEN 'superadmin' THEN 'super_admin'
      ELSE _role::text
    END
  );
$function$;

DO $guard$ BEGIN IF md5(pg_get_functiondef('public.has_role_v2(uuid,text)'::regprocedure)) <> '6806d51a78bd1567a745dfcc15247530' THEN RAISE EXCEPTION 'Role helper source drift'; END IF; END $guard$;
CREATE OR REPLACE FUNCTION public.has_role_v2(_user_id uuid, _role_code text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT public.admin_mfa_allowed() AND CASE
    -- Виртуальный umbrella-код: любой сотрудник (не базовый 'user')
    WHEN _role_code = 'employee' THEN EXISTS (
      SELECT 1
      FROM public.user_roles_v2 ur
      JOIN public.roles r ON r.id = ur.role_id
      WHERE ur.user_id = _user_id
        AND r.code <> 'user'
    )
    ELSE EXISTS (
      SELECT 1
      FROM public.user_roles_v2 ur
      JOIN public.roles r ON r.id = ur.role_id
      WHERE ur.user_id = _user_id
        AND r.code = CASE _role_code
          WHEN 'super-admin' THEN 'super_admin'
          WHEN 'superadmin'  THEN 'super_admin'
          ELSE _role_code
        END
    )
  END;
$function$;

DO $guard$ BEGIN IF md5(pg_get_functiondef('public.is_super_admin(uuid)'::regprocedure)) <> '0389d30cb3480196a9a3040de25c9684' THEN RAISE EXCEPTION 'Role helper source drift'; END IF; END $guard$;
CREATE OR REPLACE FUNCTION public.is_super_admin(_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT public.admin_mfa_allowed() AND EXISTS (
    SELECT 1 
    FROM user_roles_v2 ur
    JOIN roles r ON ur.role_id = r.id
    WHERE ur.user_id = _user_id
    AND r.code = 'super_admin'
  )
$function$;

COMMIT;
