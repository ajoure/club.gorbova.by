-- Read-only closure gate for the same own-copy restore transaction BEFORE COMMIT.
-- This is not a snapshot-completeness, native configuration, or cutover approval.
-- Caller MUST bind the connection to ypwsuumurrtkxatoyqhk and use ON_ERROR_STOP.
DO $copy_restore_gate$
DECLARE function_digest text; policy_digest text; registry_digest text;
 names text[]:=ARRAY['invoke_bepaid_webhook_realtime_queue','invoke_instagram_monitor_worker','invoke_process_scheduled_broadcasts','invoke_referral_redemption_worker','invoke_sales_runtime_worker','invoke_telegram_daily_summary','notify_admins_on_ticket_message','trigger_card_verification','copy_preview_is_qa_user','copy_preview_access_token_hook','copy_preview_pre_request'];
BEGIN
 IF pg_catalog.current_setting('gorbova.copy_target_ref',true) IS DISTINCT FROM 'ypwsuumurrtkxatoyqhk'
 OR pg_catalog.current_setting('gorbova.copy_gate_mode',true) IS DISTINCT FROM 'closed_restore_rehearsal'
 THEN RAISE EXCEPTION 'copy_restore_connection_or_mode_not_attested'; END IF;
 IF (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=ANY(names))<>11
 THEN RAISE EXCEPTION 'copy_restore_fence_functions_missing'; END IF;
 SELECT pg_catalog.md5(string_agg(row(p.oid::regprocedure::text,p.proowner,p.proacl,p.proconfig,pg_catalog.pg_get_functiondef(p.oid))::text,E'\n' ORDER BY p.oid::regprocedure::text))
 INTO function_digest FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=ANY(names);
 IF function_digest IS DISTINCT FROM 'adb7a8fde1dd8d25852465e75858e30f'
 THEN RAISE EXCEPTION 'copy_restore_fence_function_or_acl_drift'; END IF;
 SELECT pg_catalog.md5(string_agg(row(polname,polcmd,polpermissive,polroles,pg_catalog.pg_get_expr(polqual,polrelid),pg_catalog.pg_get_expr(polwithcheck,polrelid))::text,E'\n' ORDER BY polname))
 INTO policy_digest FROM pg_catalog.pg_policy WHERE polrelid='storage.objects'::regclass;
 IF policy_digest IS DISTINCT FROM 'b8447d0c916cf7dd34767d1133dd5177'
 THEN RAISE EXCEPTION 'copy_restore_storage_policy_drift'; END IF;
 SELECT pg_catalog.md5(row(c.relowner,c.relacl,c.relrowsecurity,c.relforcerowsecurity,(SELECT array_agg(pg_catalog.pg_get_constraintdef(t.oid) ORDER BY t.conname) FROM pg_catalog.pg_constraint t WHERE t.conrelid=c.oid))::text)
 INTO registry_digest FROM pg_catalog.pg_class c WHERE c.oid='copy_preview.qa_users'::regclass;
 IF registry_digest IS DISTINCT FROM '0791bcc87f8a668be3e12e1efccb2945'
 OR EXISTS(SELECT 1 FROM copy_preview.qa_users)
 OR pg_catalog.has_schema_privilege('anon','copy_preview','USAGE')
 OR pg_catalog.has_schema_privilege('authenticated','copy_preview','USAGE')
 THEN RAISE EXCEPTION 'copy_restore_qa_registry_drift_or_not_empty'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='authenticator' AND rolconfig @> ARRAY['pgrst.db_pre_request=public.copy_preview_pre_request'])
 OR EXISTS(SELECT 1 FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) c WHERE s.setrole='authenticator'::regrole AND s.setdatabase=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database()) AND c LIKE 'pgrst.db_pre_request=%' AND c<>'pgrst.db_pre_request=public.copy_preview_pre_request')
 THEN RAISE EXCEPTION 'copy_restore_data_api_hook_drift'; END IF;
 IF NOT EXISTS(SELECT 1 FROM storage.buckets) OR EXISTS(SELECT 1 FROM storage.buckets WHERE public)
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 THEN RAISE EXCEPTION 'copy_restore_public_storage_or_background_work'; END IF;
END $copy_restore_gate$;
