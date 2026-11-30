-- Synthetic identities exist only in this transaction; no JWT is generated or used.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Target is injected by the ref-guarded client, never inferred from a linked project.
SET LOCAL copy.acceptance_target='__COPY_ACCEPTANCE_TARGET__';
DO $$ BEGIN
 IF (SELECT md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))) IS DISTINCT FROM 'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR (SELECT count(*) FROM auth.users)<>513 OR (SELECT count(*) FROM storage.objects)<>3526
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR EXISTS(SELECT 1 FROM auth.users WHERE id IN ('ffffffff-0000-4000-8000-000000000001','ffffffff-0000-4000-8000-000000000002'))
 OR EXISTS(SELECT 1 FROM public.profiles WHERE email IN ('copy-rls-one@example.invalid','copy-rls-two@example.invalid'))
 OR EXISTS(SELECT 1 FROM public.support_tickets WHERE id IN ('ffffffff-0000-4000-8000-000000000011','ffffffff-0000-4000-8000-000000000012'))
 OR EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('anon','authenticated') AND rolbypassrls)
 OR EXISTS(SELECT 1 FROM pg_class WHERE oid IN ('public.profiles'::regclass,'public.support_tickets'::regclass,'public.ticket_messages'::regclass,'public.user_roles'::regclass) AND NOT relrowsecurity)
 THEN RAISE EXCEPTION 'copy_rls_target_or_fixture_drift'; END IF;
END $$;
INSERT INTO auth.users(id,aud,role,email,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
VALUES ('ffffffff-0000-4000-8000-000000000001','authenticated','authenticated','copy-rls-one@example.invalid',now(),'{}','{"full_name":"Synthetic Copy One"}',now(),now()),
 ('ffffffff-0000-4000-8000-000000000002','authenticated','authenticated','copy-rls-two@example.invalid',now(),'{}','{"full_name":"Synthetic Copy Two"}',now(),now());
INSERT INTO public.support_tickets(id,ticket_number,profile_id,user_id,subject,description)
SELECT CASE user_id WHEN 'ffffffff-0000-4000-8000-000000000001' THEN 'ffffffff-0000-4000-8000-000000000011'::uuid ELSE 'ffffffff-0000-4000-8000-000000000012'::uuid END,
 CASE user_id WHEN 'ffffffff-0000-4000-8000-000000000001' THEN 'SYNTHETIC-COPY-RLS-ONE' ELSE 'SYNTHETIC-COPY-RLS-TWO' END,
 id,user_id,'Synthetic RLS fixture','Never committed or sent'
FROM public.profiles WHERE user_id IN ('ffffffff-0000-4000-8000-000000000001','ffffffff-0000-4000-8000-000000000002');
INSERT INTO public.ticket_messages(ticket_id,author_type,message,is_internal)
VALUES ('ffffffff-0000-4000-8000-000000000011','support','Synthetic visible',false),
 ('ffffffff-0000-4000-8000-000000000011','support','Synthetic internal',true),
 ('ffffffff-0000-4000-8000-000000000012','support','Synthetic other customer',false);
SET LOCAL request.jwt.claims='{"role":"authenticated","sub":"ffffffff-0000-4000-8000-000000000001"}';
SET LOCAL request.jwt.claim.sub='ffffffff-0000-4000-8000-000000000001';
SET LOCAL request.jwt.claim.role='authenticated';
SET LOCAL ROLE authenticated;
DO $$ DECLARE n integer; BEGIN
 IF (SELECT count(*) FROM public.profiles WHERE user_id='ffffffff-0000-4000-8000-000000000001')<>1
 OR EXISTS(SELECT 1 FROM public.profiles WHERE user_id='ffffffff-0000-4000-8000-000000000002')
 THEN RAISE EXCEPTION 'copy_rls_profile_read_failed'; END IF;
 UPDATE public.profiles SET full_name='Synthetic Self Edit' WHERE user_id='ffffffff-0000-4000-8000-000000000001';
 GET DIAGNOSTICS n=ROW_COUNT;IF n<>1 THEN RAISE EXCEPTION 'copy_rls_self_edit_failed';END IF;
 UPDATE public.profiles SET full_name='Must Not Change' WHERE user_id='ffffffff-0000-4000-8000-000000000002';
 GET DIAGNOSTICS n=ROW_COUNT;IF n<>0 THEN RAISE EXCEPTION 'copy_rls_foreign_edit_allowed';END IF;
 IF (SELECT count(*) FROM public.support_tickets WHERE id='ffffffff-0000-4000-8000-000000000011')<>1
 OR EXISTS(SELECT 1 FROM public.support_tickets WHERE id='ffffffff-0000-4000-8000-000000000012')
 OR (SELECT count(*) FROM public.ticket_messages WHERE ticket_id='ffffffff-0000-4000-8000-000000000011')<>1
 OR EXISTS(SELECT 1 FROM public.ticket_messages WHERE ticket_id='ffffffff-0000-4000-8000-000000000012')
 OR EXISTS(SELECT 1 FROM public.ticket_messages WHERE is_internal)
 THEN RAISE EXCEPTION 'copy_rls_ticket_isolation_failed'; END IF;
 INSERT INTO public.ticket_messages(ticket_id,author_id,author_type,message)
 VALUES ('ffffffff-0000-4000-8000-000000000011','ffffffff-0000-4000-8000-000000000001','user','Synthetic own message');
 BEGIN
  INSERT INTO public.ticket_messages(ticket_id,author_id,author_type,message)
  VALUES ('ffffffff-0000-4000-8000-000000000012','ffffffff-0000-4000-8000-000000000001','user','Must be rejected');
  RAISE EXCEPTION 'copy_rls_foreign_message_allowed';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  INSERT INTO public.user_roles(user_id,role) VALUES ('ffffffff-0000-4000-8000-000000000001','admin');
  RAISE EXCEPTION 'copy_rls_admin_escalation_allowed';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET LOCAL request.jwt.claims='{"role":"anon"}';
SET LOCAL request.jwt.claim.sub='';
SET LOCAL request.jwt.claim.role='anon';
SET LOCAL ROLE anon;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.profiles) OR EXISTS(SELECT 1 FROM public.support_tickets) OR EXISTS(SELECT 1 FROM public.ticket_messages)
 THEN RAISE EXCEPTION 'copy_rls_anonymous_data_visible';END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM auth.users)<>515
 OR (SELECT count(*) FROM net.http_request_queue)<>1
 OR EXISTS(SELECT 1 FROM net.http_request_queue WHERE url NOT LIKE ('https://'||current_setting('copy.acceptance_target')||'.supabase.co/%'))
 THEN RAISE EXCEPTION 'copy_rls_fixture_or_effect_count_failed';END IF;
END $$;
ROLLBACK;
SELECT 'PASS' AS synthetic_rls_rollback, false AS jwt_generated, false AS users_persisted, false AS external_messages_sent;
