-- q382fae own-copy overlay only. Never apply to Source/Lovable.
BEGIN;
SET LOCAL statement_timeout='10s';
DO $guard$ BEGIN
 IF md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))<>'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR EXISTS(SELECT 1 FROM storage.buckets WHERE public)
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR to_regclass('copy_preview.telegram_ingress_updates') IS NOT NULL
 THEN RAISE EXCEPTION 'copy_fences_or_fresh_overlay_required';END IF;
END $guard$;
CREATE TABLE copy_preview.telegram_ingress_updates(
 bot_id bigint NOT NULL CHECK(bot_id=5460222138),
 update_id bigint NOT NULL CHECK(update_id BETWEEN -2147483648 AND 9007199254740991),
 binding_nonce text NOT NULL CHECK(binding_nonce~'^[a-f0-9]{32}$'),
 kind text NOT NULL CHECK(kind IN ('probe','private_start','ignored')),
 chat_id bigint,
 payload_sha256 text NOT NULL CHECK(payload_sha256~'^[a-f0-9]{64}$'),
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object' AND octet_length(payload::text)<=262144),
 received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(bot_id,update_id),
 CHECK((kind='probe' AND update_id<0 AND chat_id IS NULL)
 OR(kind='private_start' AND update_id>=0 AND chat_id IS NOT NULL AND chat_id>0)
 OR(kind='ignored' AND update_id>=0))
);
ALTER TABLE copy_preview.telegram_ingress_updates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON copy_preview.telegram_ingress_updates FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON copy_preview.telegram_ingress_updates TO service_role;
CREATE FUNCTION public.copy_telegram_ingress_accept(p_binding_nonce text,p_bot_id bigint,p_update_id bigint,p_kind text,p_chat_id bigint,p_payload_sha256 text,p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
DECLARE inserted int;existing_hash text;
BEGIN
 IF current_user<>'service_role' OR p_bot_id<>5460222138
 OR (p_payload->>'update_id')::bigint IS DISTINCT FROM p_update_id
 THEN RAISE EXCEPTION 'service_copy_bot_required';END IF;
 INSERT INTO copy_preview.telegram_ingress_updates(bot_id,update_id,binding_nonce,kind,chat_id,payload_sha256,payload)
 VALUES(p_bot_id,p_update_id,p_binding_nonce,p_kind,p_chat_id,p_payload_sha256,p_payload)
 ON CONFLICT(bot_id,update_id) DO NOTHING;
 GET DIAGNOSTICS inserted=ROW_COUNT;
 SELECT payload_sha256 INTO existing_hash FROM copy_preview.telegram_ingress_updates WHERE bot_id=p_bot_id AND update_id=p_update_id;
 RETURN jsonb_build_object('accepted',existing_hash=p_payload_sha256,'duplicate',inserted=0);
END $fn$;
REVOKE ALL ON FUNCTION public.copy_telegram_ingress_accept(text,bigint,bigint,text,bigint,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.copy_telegram_ingress_accept(text,bigint,bigint,text,bigint,text,jsonb) TO service_role;
COMMIT;
