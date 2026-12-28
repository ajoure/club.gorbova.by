-- Periodic email token cleanup for current administrative role membership.
-- Password credentials and existing sessions are intentionally unchanged.
CREATE OR REPLACE FUNCTION public.cleanup_admin_email_tokens_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '2s'
AS $function$
DECLARE
  member_ids uuid[];
  deleted_tokens bigint;
  cleared_recovery bigint;
BEGIN
  -- Avoid row locks and writes when there is nothing to clean.
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles_v2 ur
    JOIN public.roles r ON r.id = ur.role_id
    JOIN auth.users u ON u.id = ur.user_id
    WHERE r.code = 'super_admin'
      AND (u.recovery_token <> '' OR EXISTS (
        SELECT 1 FROM auth.one_time_tokens t WHERE t.user_id = u.id))
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'one_time_tokens_deleted', 0, 'recovery_tokens_cleared', 0);
  END IF;

  -- Match the issuer's users-before-tokens lock order, including empty fields.
  SELECT pg_catalog.array_agg(m.id) INTO member_ids
  FROM (
    SELECT u.id
    FROM auth.users u
    JOIN public.user_roles_v2 ur ON ur.user_id = u.id
    JOIN public.roles r ON r.id = ur.role_id
    WHERE r.code = 'super_admin'
    ORDER BY u.id
    FOR UPDATE OF u
  ) m;

  UPDATE auth.users AS u SET recovery_token = ''
  WHERE u.id = ANY(member_ids) AND u.recovery_token <> '';
  GET DIAGNOSTICS cleared_recovery = ROW_COUNT;

  DELETE FROM auth.one_time_tokens AS t WHERE t.user_id = ANY(member_ids);
  GET DIAGNOSTICS deleted_tokens = ROW_COUNT;

  IF deleted_tokens > 0 OR cleared_recovery > 0 THEN
    INSERT INTO public.audit_logs (actor_type, action, entity_type, meta)
    VALUES ('system', 'admin_email_tokens_cleaned', 'auth_policy',
      pg_catalog.jsonb_build_object(
        'one_time_tokens_deleted', deleted_tokens,
        'recovery_tokens_cleared', cleared_recovery));
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'one_time_tokens_deleted', deleted_tokens,
    'recovery_tokens_cleared', cleared_recovery);
END;
$function$;

ALTER FUNCTION public.cleanup_admin_email_tokens_v1() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cleanup_admin_email_tokens_v1()
  FROM PUBLIC, anon, authenticated, service_role;

-- Remove any non-owner EXECUTE inherited from environment default privileges.
DO $acl$
DECLARE grantee_name text;
BEGIN
  FOR grantee_name IN
    SELECT pg_catalog.pg_get_userbyid(a.grantee)
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
    WHERE p.oid = 'public.cleanup_admin_email_tokens_v1()'::regprocedure
      AND a.grantee <> 0 AND a.grantee <> p.proowner
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION public.cleanup_admin_email_tokens_v1() FROM %I', grantee_name);
  END LOOP;
END;
$acl$;

-- Keep an identical existing job; fail closed on a conflicting definition.
DO $schedule$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'admin_email_cleanup_requires_postgres';
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'admin-email-token-cleanup-v1') THEN
    IF (SELECT count(*) FROM cron.job WHERE jobname = 'admin-email-token-cleanup-v1') <> 1
       OR NOT EXISTS (
         SELECT 1 FROM cron.job
         WHERE jobname = 'admin-email-token-cleanup-v1'
           AND schedule = '* * * * *'
           AND command = 'SELECT public.cleanup_admin_email_tokens_v1();'
           AND username = 'postgres' AND database = current_database()
           AND active
       ) THEN
      RAISE EXCEPTION 'admin_email_cleanup_job_conflict';
    END IF;
  ELSE
    PERFORM cron.schedule(
      'admin-email-token-cleanup-v1', '* * * * *',
      'SELECT public.cleanup_admin_email_tokens_v1();');
  END IF;
END;
$schedule$;
