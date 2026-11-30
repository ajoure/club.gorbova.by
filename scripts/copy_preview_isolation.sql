-- Own-copy-only DDL. This is deliberately NOT an automatic source migration.
DO $guard$ BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))) IS DISTINCT FROM 'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM storage.objects)<>3526
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR EXISTS(SELECT 1 FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) c WHERE s.setrole='authenticator'::regrole AND c LIKE 'pgrst.db_pre_request=%')
 OR to_regprocedure('public.copy_preview_access_token_hook(jsonb)') IS NOT NULL
 OR to_regprocedure('public.copy_preview_pre_request()') IS NOT NULL
 THEN RAISE EXCEPTION 'copy_preview_target_or_baseline_drift'; END IF;
END $guard$;
CREATE FUNCTION public.copy_preview_access_token_hook(event jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT jsonb_build_object('error',jsonb_build_object('http_code',403,'message','Copy preview is closed'));
$$;
REVOKE ALL ON FUNCTION public.copy_preview_access_token_hook(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.copy_preview_access_token_hook(jsonb) TO supabase_auth_admin;
CREATE FUNCTION public.copy_preview_pre_request() RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF coalesce(current_setting('request.jwt.claims',true),'{}')::jsonb->>'role' IS DISTINCT FROM 'service_role'
 THEN RAISE SQLSTATE 'PT403' USING MESSAGE='copy_preview_closed'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.copy_preview_pre_request() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.copy_preview_pre_request() TO anon, authenticated, service_role;
CREATE POLICY copy_preview_closed ON storage.objects AS RESTRICTIVE FOR ALL TO anon, authenticated USING(false) WITH CHECK(false);
ALTER ROLE authenticator SET pgrst.db_pre_request='public.copy_preview_pre_request';
NOTIFY pgrst, 'reload config';
