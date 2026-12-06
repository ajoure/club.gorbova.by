-- Own copy only: reviewed operator attestation, no Source migration/deploy.
BEGIN;
SET LOCAL gorbova.copy_target_ref='__GORBOVA_COPY_PROJECT_REF__';
DO $guard$ BEGIN
 IF current_setting('gorbova.copy_target_ref',true)<>'__GORBOVA_COPY_PROJECT_REF__'
 OR md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))<>'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR EXISTS(SELECT 1 FROM storage.buckets WHERE public) OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 THEN RAISE EXCEPTION 'copy_fences_required';END IF;
END $guard$;
CREATE TABLE copy_preview.telegram_test_binding(
 bot_id bigint PRIMARY KEY CHECK(bot_id=5460222138),
 username text NOT NULL CHECK(username='ajoureDOC_bot'),
 decision text NOT NULL CHECK(decision='q116851'),
 created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO copy_preview.telegram_test_binding VALUES(5460222138,'ajoureDOC_bot','q116851',now());
CREATE TABLE copy_preview.telegram_test_updates(
 bot_id bigint NOT NULL REFERENCES copy_preview.telegram_test_binding(bot_id),
 update_id bigint NOT NULL,
 kind text NOT NULL CHECK(kind IN ('probe','private_start','ignored')),
 chat_id bigint,
 payload_sha256 text NOT NULL CHECK(payload_sha256~'^[a-f0-9]{64}$'),
 received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(bot_id,update_id),
 CHECK((kind='probe' AND update_id BETWEEN -2147483648 AND -1 AND chat_id IS NULL)
    OR(kind='private_start' AND update_id BETWEEN 0 AND 9007199254740991 AND chat_id IS NOT NULL AND chat_id>0)
    OR(kind='ignored' AND update_id BETWEEN 0 AND 9007199254740991 AND chat_id IS NULL))
);
ALTER TABLE copy_preview.telegram_test_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE copy_preview.telegram_test_updates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON copy_preview.telegram_test_binding,copy_preview.telegram_test_updates FROM PUBLIC,anon,authenticated;
GRANT USAGE ON SCHEMA copy_preview TO service_role;
GRANT SELECT ON copy_preview.telegram_test_binding TO service_role;
GRANT SELECT,INSERT ON copy_preview.telegram_test_updates TO service_role;
CREATE FUNCTION public.copy_telegram_test_accept(p_bot_id bigint,p_update_id bigint,p_kind text,p_chat_id bigint,p_payload_sha256 text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
DECLARE inserted int;existing_hash text;
BEGIN
 IF current_user<>'service_role' OR p_bot_id<>5460222138 THEN RAISE EXCEPTION 'service_test_bot_required';END IF;
 INSERT INTO copy_preview.telegram_test_updates(bot_id,update_id,kind,chat_id,payload_sha256)
 VALUES(p_bot_id,p_update_id,p_kind,p_chat_id,p_payload_sha256) ON CONFLICT(bot_id,update_id) DO NOTHING;
 GET DIAGNOSTICS inserted=ROW_COUNT;
 SELECT payload_sha256 INTO existing_hash FROM copy_preview.telegram_test_updates WHERE bot_id=p_bot_id AND update_id=p_update_id;
 RETURN jsonb_build_object('accepted',existing_hash=p_payload_sha256,'duplicate',inserted=0);
END $fn$;
REVOKE ALL ON FUNCTION public.copy_telegram_test_accept(bigint,bigint,text,bigint,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.copy_telegram_test_accept(bigint,bigint,text,bigint,text) TO service_role;
COMMIT;
