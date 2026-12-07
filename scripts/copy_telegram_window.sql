-- Copy-only overlay, never a Source migration. Bound project ref is operator-verified.
BEGIN;
SET LOCAL statement_timeout='10s';
DO $guard$ BEGIN
 IF md5(pg_get_functiondef('public.invoke_process_scheduled_broadcasts()'::regprocedure))<>'f6eb57a1c928ccaffa3e686d8b8ef1a2'
 OR EXISTS(SELECT 1 FROM storage.buckets WHERE public)
 OR EXISTS(SELECT 1 FROM cron.job WHERE active) OR EXISTS(SELECT 1 FROM net.http_request_queue)
 OR to_regclass('copy_preview.telegram_window_updates') IS NOT NULL
 THEN RAISE EXCEPTION 'copy_fences_or_fresh_overlay_required';END IF;
END $guard$;
CREATE TABLE copy_preview.telegram_window_updates(
 window_id text NOT NULL CHECK(window_id~'^[a-f0-9]{32}$'),
 bot_id bigint NOT NULL CHECK(bot_id=5460222138),
 update_id bigint NOT NULL CHECK(update_id BETWEEN -2147483648 AND 9007199254740991),
 kind text NOT NULL CHECK(kind IN ('probe','private_start','ignored')),
 chat_id bigint,
 payload_sha256 text NOT NULL CHECK(payload_sha256~'^[a-f0-9]{64}$'),
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(window_id,bot_id,update_id),
 CHECK((kind='probe' AND update_id<0 AND chat_id IS NULL)
 OR(kind='private_start' AND update_id>=0 AND chat_id IS NOT NULL AND chat_id>0)
 OR(kind='ignored' AND update_id>=0 AND chat_id IS NULL))
);
ALTER TABLE copy_preview.telegram_window_updates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON copy_preview.telegram_window_updates FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON copy_preview.telegram_window_updates TO service_role;
CREATE FUNCTION public.copy_telegram_window_accept(p_window_id text,p_bot_id bigint,p_update_id bigint,p_kind text,p_chat_id bigint,p_payload_sha256 text,p_payload jsonb,p_window_start bigint,p_window_end bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $fn$
DECLARE inserted int;existing_hash text;
BEGIN
 IF current_user<>'service_role' OR p_bot_id<>5460222138 OR p_window_end-p_window_start<>900
 OR extract(epoch from clock_timestamp())<p_window_start OR extract(epoch from clock_timestamp())>=p_window_end
 OR octet_length(p_payload::text)>262144 OR (p_payload->>'update_id')::bigint IS DISTINCT FROM p_update_id
 THEN RAISE EXCEPTION 'active_service_copy_window_required';END IF;
 INSERT INTO copy_preview.telegram_window_updates(window_id,bot_id,update_id,kind,chat_id,payload_sha256,payload)
 VALUES(p_window_id,p_bot_id,p_update_id,p_kind,p_chat_id,p_payload_sha256,p_payload)
 ON CONFLICT(window_id,bot_id,update_id) DO NOTHING;
 GET DIAGNOSTICS inserted=ROW_COUNT;
 SELECT payload_sha256 INTO existing_hash FROM copy_preview.telegram_window_updates WHERE window_id=p_window_id AND bot_id=p_bot_id AND update_id=p_update_id;
 RETURN jsonb_build_object('accepted',existing_hash=p_payload_sha256,'duplicate',inserted=0);
END $fn$;
REVOKE ALL ON FUNCTION public.copy_telegram_window_accept(text,bigint,bigint,text,bigint,text,jsonb,bigint,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.copy_telegram_window_accept(text,bigint,bigint,text,bigint,text,jsonb,bigint,bigint) TO service_role;
COMMIT;
