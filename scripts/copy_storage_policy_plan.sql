-- Own-copy-only performance correction; deliberately not an automatic Source migration.
-- Keep owner predicates/roles intact; cache stable auth.uid() once per statement.
DO $copy_storage_plan$
DECLARE r record; q text; w text; after_q text; after_w text;
 before_others text; after_others text; normalized_q text; normalized_w text;
 targets text[]:=ARRAY['Owner delete charter','Owner read charter','Owner upload charter','Users can view own document files'];
BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))) IS DISTINCT FROM 'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM public.profiles)<>12099
 OR (SELECT count(*) FROM storage.objects)<>3526 OR EXISTS(SELECT 1 FROM copy_preview.qa_users)
 OR EXISTS(SELECT 1 FROM net.http_request_queue) OR EXISTS(SELECT 1 FROM cron.job WHERE active)
 OR (SELECT provolatile FROM pg_proc WHERE oid='auth.uid()'::regprocedure)<>'s'
 OR NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid='public.profiles_user_id_key'::regclass AND indisvalid)
 OR NOT EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='storage.objects'::regclass AND polname='copy_preview_closed' AND NOT polpermissive)
 OR (SELECT count(*) FROM pg_policy WHERE polrelid='storage.objects'::regclass AND polname=ANY(targets))<>4
 THEN RAISE EXCEPTION 'copy_storage_plan_target_or_baseline_drift'; END IF;
 SELECT md5(string_agg(row(polname,polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid))::text,E'\n' ORDER BY polname))
 INTO before_others FROM pg_policy WHERE polrelid='storage.objects'::regclass AND NOT(polname=ANY(targets));
 FOR r IN SELECT p.*,pg_get_expr(p.polqual,p.polrelid) old_q,pg_get_expr(p.polwithcheck,p.polrelid) old_w,
   md5(coalesce(pg_get_expr(p.polqual,p.polrelid),'')||E'\n'||coalesce(pg_get_expr(p.polwithcheck,p.polrelid),'')) old_md5
  FROM pg_policy p WHERE p.polrelid='storage.objects'::regclass AND p.polname=ANY(targets) ORDER BY p.polname LOOP
  IF r.old_md5 IS DISTINCT FROM (CASE r.polname
   WHEN 'Owner delete charter' THEN '94d1f69fb6af02c11a89e95bca9b3b60'
   WHEN 'Owner read charter' THEN '94d1f69fb6af02c11a89e95bca9b3b60'
   WHEN 'Owner upload charter' THEN '936d52e40850a756e6db69c5038d21e9'
   WHEN 'Users can view own document files' THEN '7ac496a8f86b7f18cc0fbb495005f368' END)
   OR NOT r.polpermissive
  THEN RAISE EXCEPTION 'copy_storage_plan_frozen_policy_drift'; END IF;
  q:=replace(r.old_q,'profiles.user_id = auth.uid()','profiles.user_id = (SELECT auth.uid())');
  w:=replace(r.old_w,'profiles.user_id = auth.uid()','profiles.user_id = (SELECT auth.uid())');
  IF q IS NOT DISTINCT FROM r.old_q AND w IS NOT DISTINCT FROM r.old_w THEN RAISE EXCEPTION 'copy_storage_plan_missing_uid_site'; END IF;
  IF q IS NOT NULL THEN EXECUTE format('ALTER POLICY %I ON storage.objects USING (%s)',r.polname,q); END IF;
  IF w IS NOT NULL THEN EXECUTE format('ALTER POLICY %I ON storage.objects WITH CHECK (%s)',r.polname,w); END IF;
  SELECT pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid) INTO after_q,after_w FROM pg_policy WHERE oid=r.oid
    AND polroles=r.polroles AND polcmd=r.polcmd AND polpermissive=r.polpermissive;
  normalized_q:=regexp_replace(after_q,'\(\s*SELECT\s+auth\.uid\(\)\s+AS\s+uid\s*\)','auth.uid()','g');
  normalized_w:=regexp_replace(after_w,'\(\s*SELECT\s+auth\.uid\(\)\s+AS\s+uid\s*\)','auth.uid()','g');
  IF normalized_q IS DISTINCT FROM r.old_q OR normalized_w IS DISTINCT FROM r.old_w
  THEN RAISE EXCEPTION 'copy_storage_plan_predicate_or_roles_changed'; END IF;
 END LOOP;
 SELECT md5(string_agg(row(polname,polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid))::text,E'\n' ORDER BY polname))
 INTO after_others FROM pg_policy WHERE polrelid='storage.objects'::regclass AND NOT(polname=ANY(targets));
 IF before_others IS DISTINCT FROM after_others THEN RAISE EXCEPTION 'copy_storage_plan_unrelated_policy_changed'; END IF;
END $copy_storage_plan$;
