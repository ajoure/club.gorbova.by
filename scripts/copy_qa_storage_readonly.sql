-- Own copy QA view: Native Storage bypasses PostgREST pre_request, so client
-- object/bucket writes need independent restrictive policies. SELECT unchanged.
DO $$ BEGIN
 IF md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))<>'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR md5(pg_get_functiondef('public.copy_preview_pre_request()'::regprocedure))<>'d6770df75113e5fb00452382d3977bc1'
 OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticator' AND rolconfig @> ARRAY['pgrst.db_pre_request=public.copy_preview_qa_pre_request'])
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM public.profiles)<>12099
 OR (SELECT count(*) FROM storage.objects)<>3526 OR EXISTS(SELECT 1 FROM copy_preview.qa_users)
 OR EXISTS(SELECT 1 FROM storage.buckets WHERE public) OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR (SELECT count(*) FROM pg_policies WHERE schemaname='storage' AND policyname='copy_qa_original_public_assets_read')<>1
 OR (SELECT md5(coalesce(jsonb_agg(to_jsonb(p) ORDER BY schemaname,tablename,policyname)::text,'')) FROM pg_policies p WHERE schemaname='storage' AND policyname<>'copy_qa_original_public_assets_read')<>'f4195f938953bc9c704bc1a068908011'
 OR EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='storage' AND policyname LIKE 'copy_qa_ro_%')
 THEN RAISE EXCEPTION 'copy_qa_storage_baseline_or_target_drift'; END IF;
END $$;
CREATE POLICY copy_qa_ro_objects_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO anon,authenticated WITH CHECK(false);
CREATE POLICY copy_qa_ro_objects_update ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon,authenticated USING(false) WITH CHECK(false);
CREATE POLICY copy_qa_ro_objects_delete ON storage.objects AS RESTRICTIVE FOR DELETE TO anon,authenticated USING(false);
CREATE POLICY copy_qa_ro_buckets_insert ON storage.buckets AS RESTRICTIVE FOR INSERT TO anon,authenticated WITH CHECK(false);
CREATE POLICY copy_qa_ro_buckets_update ON storage.buckets AS RESTRICTIVE FOR UPDATE TO anon,authenticated USING(false) WITH CHECK(false);
CREATE POLICY copy_qa_ro_buckets_delete ON storage.buckets AS RESTRICTIVE FOR DELETE TO anon,authenticated USING(false);
