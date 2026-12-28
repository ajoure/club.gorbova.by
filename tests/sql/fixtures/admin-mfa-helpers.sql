CREATE OR REPLACE FUNCTION public.has_role_v2(_user_id uuid, _role_code text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT CASE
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

CREATE OR REPLACE FUNCTION public.has_admin_resource_access(_user_id uuid, _section_code text, _resource_code text, _min_level text DEFAULT 'view'::text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT coalesce(max(CASE access.access_level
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

CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role app_role)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT public.has_role_v2(
    _user_id,
    CASE _role::text
      WHEN 'superadmin' THEN 'super_admin'
      ELSE _role::text
    END
  );
$function$;

CREATE OR REPLACE FUNCTION public.is_super_admin(_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 
    FROM user_roles_v2 ur
    JOIN roles r ON ur.role_id = r.id
    WHERE ur.user_id = _user_id
    AND r.code = 'super_admin'
  )
$function$;
