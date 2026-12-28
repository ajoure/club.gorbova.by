-- Periodic email token cleanup for current administrative role membership.
-- Password credentials and existing sessions are intentionally unchanged.
CREATE OR REPLACE FUNCTION public.cleanup_admin_email_tokens_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  deleted_tokens bigint;
  cleared_recovery bigint;
BEGIN
  WITH members AS MATERIALIZED (
    SELECT ur.user_id
    FROM public.user_roles_v2 AS ur
    JOIN public.roles AS r ON r.id = ur.role_id
    WHERE r.code = 'super_admin'
  ), removed AS (
    DELETE FROM auth.one_time_tokens AS t
    USING members AS m
    WHERE t.user_id = m.user_id
    RETURNING 1
  ), cleared AS (
    UPDATE auth.users AS u
    SET recovery_token = ''
    FROM members AS m
    WHERE u.id = m.user_id AND u.recovery_token <> ''
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM removed), (SELECT count(*) FROM cleared)
  INTO deleted_tokens, cleared_recovery;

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
