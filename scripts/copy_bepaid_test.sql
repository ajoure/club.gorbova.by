-- Temporary own-copy acceptance ledger. No production tables/handlers modified.
DO $$ BEGIN
 IF md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))<>'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR EXISTS(SELECT 1 FROM storage.buckets WHERE public) OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 THEN RAISE EXCEPTION 'own_copy_closed_fence_required'; END IF;
END $$;
CREATE TABLE copy_preview.bepaid_test_runs(
 run_id uuid PRIMARY KEY,
 tracking_id text UNIQUE NOT NULL CHECK(tracking_id='copy-bepaid-qa-'||replace(run_id::text,'-','')),
 test boolean NOT NULL DEFAULT true CHECK(test),
 amount integer NOT NULL DEFAULT 100 CHECK(amount=100),
 currency text NOT NULL DEFAULT 'BYN' CHECK(currency='BYN'),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL CHECK(expires_at>created_at AND expires_at<=created_at+interval '1 hour'),
 transaction_uid text UNIQUE,
 status text NOT NULL DEFAULT 'registered' CHECK(status IN ('registered','successful','failed','pending','incomplete','error')),
 callback_count integer NOT NULL DEFAULT 0,
 auth_method text CHECK(auth_method IN ('rsa','basic')),
 payload_sha256 text CHECK(payload_sha256 ~ '^[a-f0-9]{64}$')
);
ALTER TABLE copy_preview.bepaid_test_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE copy_preview.bepaid_test_runs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON copy_preview.bepaid_test_runs FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.copy_bepaid_test_accept(p_run uuid,p_tracking text,p_uid text,p_status text,p_amount integer,p_currency text,p_test boolean,p_auth_method text,p_payload_sha256 text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,copy_preview AS $$
DECLARE r copy_preview.bepaid_test_runs; duplicate boolean;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR p_test IS DISTINCT FROM true OR p_amount IS DISTINCT FROM 100 OR p_currency IS DISTINCT FROM 'BYN'
 OR p_tracking IS DISTINCT FROM 'copy-bepaid-qa-'||replace(p_run::text,'-','')
 OR p_uid IS NULL OR p_uid!~'^[a-zA-Z0-9_-]{1,128}$' OR p_status IS NULL OR p_status NOT IN ('successful','failed','pending','incomplete','error')
 OR p_auth_method IS NULL OR p_auth_method NOT IN ('rsa','basic') OR p_payload_sha256 IS NULL OR p_payload_sha256!~'^[a-f0-9]{64}$'
 THEN RAISE EXCEPTION 'owned_test_callback_required'; END IF;
 SELECT * INTO r FROM copy_preview.bepaid_test_runs WHERE run_id=p_run AND tracking_id=p_tracking AND test AND expires_at>now() FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('accepted',false); END IF;
 IF r.transaction_uid IS NOT NULL AND r.transaction_uid<>p_uid THEN RAISE EXCEPTION 'test_uid_conflict'; END IF;
 IF r.status='successful' AND p_status<>'successful' THEN RAISE EXCEPTION 'test_status_regression'; END IF;
 duplicate:=r.transaction_uid=p_uid AND r.status=p_status;
 UPDATE copy_preview.bepaid_test_runs SET transaction_uid=p_uid,status=p_status,callback_count=callback_count+1,auth_method=p_auth_method,payload_sha256=p_payload_sha256 WHERE run_id=p_run;
 RETURN jsonb_build_object('accepted',true,'duplicate',coalesce(duplicate,false));
END $$;
REVOKE ALL ON FUNCTION public.copy_bepaid_test_accept(uuid,text,text,text,integer,text,boolean,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.copy_bepaid_test_accept(uuid,text,text,text,integer,text,boolean,text,text) TO service_role;
