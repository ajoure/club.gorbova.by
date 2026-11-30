-- Own-copy only; add a separate QA pre-request, preserving existing verifiers.
DO $guard$ BEGIN
 IF md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure)) IS DISTINCT FROM 'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR md5(pg_get_functiondef('public.copy_preview_pre_request()'::regprocedure)) IS DISTINCT FROM 'd6770df75113e5fb00452382d3977bc1'
 OR to_regprocedure('public.copy_preview_qa_pre_request()') IS NOT NULL
 OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='storage.objects'::regclass AND polname='copy_qa_original_public_assets_read')
 OR (SELECT count(*) FROM storage.buckets WHERE id IN ('training-assets','avatars','webinar-prestart','signatures','owner-photos','training-content') AND NOT public)<>6
 OR EXISTS(SELECT 1 FROM copy_preview.qa_users) OR EXISTS(SELECT 1 FROM cron.job WHERE active)
 OR EXISTS(SELECT 1 FROM net.http_request_queue) OR EXISTS(SELECT 1 FROM storage.buckets WHERE public)
 THEN RAISE EXCEPTION 'copy_qa_baseline_or_target_drift'; END IF;
END $guard$;
CREATE POLICY copy_qa_original_public_assets_read ON storage.objects AS PERMISSIVE FOR SELECT TO authenticated
USING (bucket_id IN ('training-assets','avatars','webinar-prestart','signatures','owner-photos','training-content') AND public.copy_preview_is_qa_user((SELECT auth.uid())));
CREATE FUNCTION public.copy_preview_qa_pre_request() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $$
DECLARE method text:=coalesce(current_setting('request.method',true),''); path text:=coalesce(current_setting('request.path',true),'');
BEGIN
 PERFORM public.copy_preview_pre_request();
 IF coalesce(current_setting('request.jwt.claims',true),'{}')::jsonb->>'role'='authenticated' THEN
  IF method NOT IN ('GET','HEAD','POST','OPTIONS') OR (method='POST' AND path NOT LIKE '/rpc/%')
  THEN RAISE SQLSTATE 'PT403' USING MESSAGE='copy_qa_read_only'; END IF;
  PERFORM set_config('transaction_read_only','on',true);
 END IF;
END $$;
REVOKE ALL ON FUNCTION public.copy_preview_qa_pre_request() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.copy_preview_qa_pre_request() TO anon,authenticated,service_role;
ALTER ROLE authenticator SET pgrst.db_pre_request='public.copy_preview_qa_pre_request';
NOTIFY pgrst,'reload config';
