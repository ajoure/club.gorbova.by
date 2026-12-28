DO $$
DECLARE result jsonb;
BEGIN
 IF (SELECT count(*) FROM cron.job WHERE jobname='admin-email-token-cleanup-v1') <> 1 THEN RAISE EXCEPTION 'duplicate job'; END IF;
 IF EXISTS(SELECT 1 FROM pg_proc WHERE oid='public.cleanup_admin_email_tokens_v1()'::regprocedure AND prosecdef) THEN RAISE EXCEPTION 'definer not required'; END IF;
 IF (SELECT proconfig FROM pg_proc WHERE oid='public.cleanup_admin_email_tokens_v1()'::regprocedure) <> ARRAY['search_path=""','lock_timeout=2s'] THEN RAISE EXCEPTION 'search path'; END IF;
 IF has_function_privilege('fixture_default_executor','public.cleanup_admin_email_tokens_v1()','execute') OR has_function_privilege('anon','public.cleanup_admin_email_tokens_v1()','execute') OR has_function_privilege('authenticated','public.cleanup_admin_email_tokens_v1()','execute') OR has_function_privilege('service_role','public.cleanup_admin_email_tokens_v1()','execute') THEN RAISE EXCEPTION 'public execution'; END IF;
 result := public.cleanup_admin_email_tokens_v1();
 IF result <> '{"one_time_tokens_deleted":3,"recovery_tokens_cleared":1}'::jsonb THEN RAISE EXCEPTION 'unexpected cleanup counts'; END IF;
 IF EXISTS(SELECT 1 FROM auth.one_time_tokens t JOIN fixture_users f ON f.id=t.user_id WHERE f.n<>2) THEN RAISE EXCEPTION 'admin token remains'; END IF;
 IF (SELECT count(*) FROM auth.one_time_tokens t JOIN fixture_users f ON f.id=t.user_id WHERE f.n=2) <> 1 THEN RAISE EXCEPTION 'client token modified'; END IF;
 IF EXISTS(SELECT 1 FROM auth.users u JOIN fixture_users f USING(id) WHERE f.n=2 AND u.recovery_token <> 'fixture-recovery') THEN RAISE EXCEPTION 'client recovery modified'; END IF;
 IF EXISTS(SELECT 1 FROM auth.users u JOIN fixture_snapshot s USING(id) WHERE (to_jsonb(u)-'recovery_token') IS DISTINCT FROM (to_jsonb(s)-'recovery_token')) THEN RAISE EXCEPTION 'unrelated user fields modified'; END IF;
 IF (SELECT count(*) FROM auth.sessions) <> 4 OR (SELECT count(*) FROM user_roles_v2) <> 4 THEN RAISE EXCEPTION 'sessions or roles modified'; END IF;
 IF (SELECT count(*) FROM audit_logs) <> 1 OR (SELECT meta FROM audit_logs) <> result THEN RAISE EXCEPTION 'aggregate audit'; END IF;
 result := public.cleanup_admin_email_tokens_v1();
 IF result <> '{"one_time_tokens_deleted":0,"recovery_tokens_cleared":0}'::jsonb OR (SELECT count(*) FROM audit_logs) <> 1 THEN RAISE EXCEPTION 'repeat or empty audit'; END IF;
 -- Membership removal takes effect immediately, while a newly assigned member is included.
 DELETE FROM user_roles_v2 WHERE user_id=(SELECT id FROM fixture_users WHERE n=1);
 UPDATE user_roles_v2 SET role_id=(SELECT id FROM roles WHERE code='super_admin') WHERE user_id=(SELECT id FROM fixture_users WHERE n=2);
 INSERT INTO auth.one_time_tokens SELECT id,'recovery','fixture-reissued' FROM fixture_users WHERE n=1;
 UPDATE auth.users SET recovery_token='fixture-reissued' WHERE id=(SELECT id FROM fixture_users WHERE n=1);
 result := public.cleanup_admin_email_tokens_v1();
 IF result <> '{"one_time_tokens_deleted":1,"recovery_tokens_cleared":1}'::jsonb THEN RAISE EXCEPTION 'live membership'; END IF;
 IF NOT EXISTS(SELECT 1 FROM auth.one_time_tokens WHERE user_id=(SELECT id FROM fixture_users WHERE n=1)) THEN RAISE EXCEPTION 'removed role included'; END IF;
END $$;
