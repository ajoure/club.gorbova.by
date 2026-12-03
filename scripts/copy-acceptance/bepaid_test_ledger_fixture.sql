\set ON_ERROR_STOP on
-- Disposable local PostgreSQL only. No Supabase connection or credentials.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA copy_preview;
CREATE SCHEMA auth;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT current_setting('request.jwt.claims',true)::jsonb->>'role' $$;
CREATE FUNCTION public.invoke_process_scheduled_broadcasts() RETURNS void LANGUAGE sql AS $$SELECT$$;
CREATE SCHEMA storage;
CREATE TABLE storage.buckets(public boolean);
CREATE SCHEMA cron;
CREATE TABLE cron.job(active boolean);
CREATE SCHEMA net;
CREATE TABLE net.http_request_queue(id integer);
-- The native environment hash is verified separately on the copy, not faked here.
-- Import only the ledger definition after its environment DO block.
\ir bepaid_test_ledger_local_definition.sql
SELECT set_config('request.jwt.claims','{"role":"service_role"}',false);
INSERT INTO copy_preview.bepaid_test_runs(run_id,tracking_id,expires_at) VALUES
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','copy-bepaid-qa-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',now()+interval '30 minutes');
DO $$DECLARE x jsonb; rejected integer:=0; BEGIN
 IF has_table_privilege('anon','copy_preview.bepaid_test_runs','SELECT')
 OR has_table_privilege('authenticated','copy_preview.bepaid_test_runs','INSERT')
 OR has_function_privilege('anon','public.copy_bepaid_test_accept(uuid,text,text,text,integer,text,boolean,text,text)','EXECUTE')
 OR has_function_privilege('authenticated','public.copy_bepaid_test_accept(uuid,text,text,text,integer,text,boolean,text,text)','EXECUTE')
 THEN RAISE EXCEPTION 'public_access_leak'; END IF;
 BEGIN PERFORM public.copy_bepaid_test_accept('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','copy-bepaid-qa-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','uid-one','successful',100,'BYN',false,'basic',repeat('a',64));
 EXCEPTION WHEN raise_exception THEN IF SQLERRM='owned_test_callback_required' THEN rejected:=rejected+1; ELSE RAISE; END IF; END;
 BEGIN PERFORM public.copy_bepaid_test_accept('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','copy-bepaid-qa-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','uid-one','successful',NULL,'BYN',true,'basic',repeat('a',64));
 EXCEPTION WHEN raise_exception THEN IF SQLERRM='owned_test_callback_required' THEN rejected:=rejected+1; ELSE RAISE; END IF; END;
 IF rejected<>2 THEN RAISE EXCEPTION 'invalid_test_or_null_amount_accepted'; END IF;
 x:=public.copy_bepaid_test_accept('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','copy-bepaid-qa-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','uid-foreign','successful',100,'BYN',true,'basic',repeat('a',64));
 IF x->>'accepted'<>'false' THEN RAISE EXCEPTION 'unknown_nonce_accepted'; END IF;
 x:=public.copy_bepaid_test_accept('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','copy-bepaid-qa-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','uid-one','successful',100,'BYN',true,'rsa',repeat('a',64));
 IF x<>jsonb_build_object('accepted',true,'duplicate',false) THEN RAISE EXCEPTION 'first_callback_wrong'; END IF;
 x:=public.copy_bepaid_test_accept('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','copy-bepaid-qa-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','uid-one','successful',100,'BYN',true,'rsa',repeat('a',64));
 IF x<>jsonb_build_object('accepted',true,'duplicate',true) THEN RAISE EXCEPTION 'duplicate_not_detected'; END IF;
 BEGIN PERFORM public.copy_bepaid_test_accept('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','copy-bepaid-qa-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','uid-two','successful',100,'BYN',true,'basic',repeat('a',64));
 EXCEPTION WHEN raise_exception THEN IF SQLERRM='test_uid_conflict' THEN rejected:=rejected+1; ELSE RAISE; END IF; END;
 BEGIN PERFORM public.copy_bepaid_test_accept('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','copy-bepaid-qa-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','uid-one','failed',100,'BYN',true,'basic',repeat('a',64));
 EXCEPTION WHEN raise_exception THEN IF SQLERRM='test_status_regression' THEN rejected:=rejected+1; ELSE RAISE; END IF; END;
 IF rejected<>4 OR (SELECT callback_count FROM copy_preview.bepaid_test_runs)<>2 OR (SELECT count(*) FROM copy_preview.bepaid_test_runs)<>1 THEN RAISE EXCEPTION 'ledger_corrupted'; END IF;
END $$;
SELECT 'PASS: private grants, false/null/foreign denial, exact success, duplicate, UID conflict, status regression' result;
