-- lovable-cron-fallback-reviewed: Successful logins have no application-only callback; a minute SQL poll is needed to observe server-created sessions without changing or blocking authentication. Dispatch reuses the existing health tick.
CREATE SCHEMA IF NOT EXISTS private;
CREATE TABLE private.admin_login_alert_config (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 recipient_user_id uuid NOT NULL REFERENCES auth.users(id),
 enabled_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE private.admin_login_alert_known (
 user_id uuid NOT NULL,
 fingerprint bytea NOT NULL,
 first_seen_at timestamptz NOT NULL,
 PRIMARY KEY(user_id,fingerprint)
);
CREATE TABLE private.admin_login_alert_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid,
 fingerprint bytea,
 account_label text NOT NULL,
 occurred_at timestamptz NOT NULL,
 address text NOT NULL,
 device text NOT NULL,
 is_test boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','dispatching','sent','uncertain')),
 attempts integer NOT NULL DEFAULT 0,
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 claimed_at timestamptz,
 attempt_id uuid,
 recipient_user_id uuid,
 recipient_chat_id bigint,
 recipient_bot_id uuid,
 message_id bigint,
 completed_at timestamptz,
 result_code text,
 UNIQUE(user_id,fingerprint)
);
CREATE UNIQUE INDEX admin_login_alert_one_test ON private.admin_login_alert_outbox(is_test) WHERE is_test;
CREATE INDEX admin_login_alert_pending ON private.admin_login_alert_outbox(next_attempt_at) WHERE status='pending';
ALTER TABLE private.admin_login_alert_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.admin_login_alert_known ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.admin_login_alert_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.admin_login_alert_config,private.admin_login_alert_known,private.admin_login_alert_outbox FROM PUBLIC,anon,authenticated,service_role;

-- Only the postgres scheduler can inspect Auth. No session identifiers are read.
CREATE FUNCTION public.collect_admin_login_alerts_v1() RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='2s' AS $$
DECLARE n integer;
BEGIN
 IF NOT pg_catalog.pg_try_advisory_xact_lock(61728,1) THEN RETURN 0; END IF;
 IF NOT EXISTS(SELECT 1 FROM private.admin_login_alert_config) THEN RETURN 0; END IF;
 WITH candidates AS (
  SELECT DISTINCT ON(s.user_id, pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(s.ip,s.user_agent)::text,'UTF8')))
   s.user_id, pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(s.ip,s.user_agent)::text,'UTF8')) fingerprint,
   COALESCE(s.created_at,now()) created_at, COALESCE(s.ip::text,'неизвестен') address, COALESCE(s.user_agent,'неизвестно') device,
   COALESCE(NULLIF(p.email,''),NULLIF(p.full_name,''),'Администратор') account_label
  FROM auth.sessions s LEFT JOIN public.profiles p ON p.user_id=s.user_id
  WHERE EXISTS(SELECT 1 FROM public.user_roles_v2 ur JOIN public.roles r ON r.id=ur.role_id WHERE ur.user_id=s.user_id AND r.code='super_admin')
   AND NOT EXISTS(SELECT 1 FROM private.admin_login_alert_known k WHERE k.user_id=s.user_id AND k.fingerprint=pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(s.ip,s.user_agent)::text,'UTF8')))
  ORDER BY s.user_id,pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(s.ip,s.user_agent)::text,'UTF8')),s.created_at
  LIMIT 100
 ), inserted AS (
  INSERT INTO private.admin_login_alert_known(user_id,fingerprint,first_seen_at)
   SELECT user_id,fingerprint,created_at FROM candidates ON CONFLICT DO NOTHING RETURNING user_id,fingerprint
 )
 INSERT INTO private.admin_login_alert_outbox(user_id,fingerprint,account_label,occurred_at,address,device)
 SELECT c.user_id,c.fingerprint,c.account_label,c.created_at,c.address,c.device FROM candidates c
 JOIN inserted i USING(user_id,fingerprint) ON CONFLICT DO NOTHING;
 GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.collect_admin_login_alerts_v1() FROM PUBLIC,anon,authenticated,service_role;

-- Configuration is installed separately using the verified private owner binding.
-- Baseline and activation are one transaction; a retry cannot re-baseline new logins.
CREATE FUNCTION public.activate_admin_login_alerts_v1(recipient uuid) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE n integer;
BEGIN
 PERFORM pg_catalog.pg_advisory_xact_lock(61728,1);
 IF EXISTS(SELECT 1 FROM private.admin_login_alert_config) THEN RAISE EXCEPTION 'already_activated'; END IF;
 IF (SELECT count(*) FROM public.profiles p JOIN public.telegram_bots b ON b.id=p.telegram_link_bot_id AND b.status='active'
     WHERE p.user_id=recipient AND p.telegram_user_id IS NOT NULL AND p.telegram_link_status='active' AND COALESCE(p.is_archived,false)=false
     AND EXISTS(SELECT 1 FROM public.user_roles_v2 ur JOIN public.roles r ON r.id=ur.role_id WHERE ur.user_id=p.user_id AND r.code='super_admin')) <> 1
 THEN RAISE EXCEPTION 'recipient_binding_not_unique'; END IF;
 INSERT INTO private.admin_login_alert_known(user_id,fingerprint,first_seen_at)
 SELECT s.user_id,pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(s.ip,s.user_agent)::text,'UTF8')),COALESCE(min(s.created_at),now())
 FROM auth.sessions s WHERE EXISTS(SELECT 1 FROM public.user_roles_v2 ur JOIN public.roles r ON r.id=ur.role_id WHERE ur.user_id=s.user_id AND r.code='super_admin')
 GROUP BY s.user_id,pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(s.ip,s.user_agent)::text,'UTF8')) ON CONFLICT DO NOTHING;
 GET DIAGNOSTICS n=ROW_COUNT;
 INSERT INTO private.admin_login_alert_config(recipient_user_id) VALUES(recipient);
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.activate_admin_login_alerts_v1(uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.claim_admin_login_alert_v1() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE e private.admin_login_alert_outbox; target record;
BEGIN
 -- An interrupted external request is retained for reconciliation, never leased again.
 UPDATE private.admin_login_alert_outbox SET status='uncertain',result_code='interrupted_dispatch'
 WHERE status='dispatching' AND claimed_at < now()-interval '10 minutes';
 SELECT p.user_id,p.telegram_user_id,p.telegram_link_bot_id INTO target
 FROM private.admin_login_alert_config c JOIN public.profiles p ON p.user_id=c.recipient_user_id
 JOIN public.telegram_bots b ON b.id=p.telegram_link_bot_id AND b.status='active'
 WHERE p.telegram_user_id IS NOT NULL AND p.telegram_link_status='active' AND COALESCE(p.is_archived,false)=false
 AND EXISTS(SELECT 1 FROM public.user_roles_v2 ur JOIN public.roles r ON r.id=ur.role_id WHERE ur.user_id=p.user_id AND r.code='super_admin');
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO e FROM private.admin_login_alert_outbox WHERE status='pending' AND next_attempt_at<=now()
 ORDER BY occurred_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN NULL; END IF;
 UPDATE private.admin_login_alert_outbox SET status='dispatching',attempts=attempts+1,claimed_at=now(),attempt_id=gen_random_uuid(),
 recipient_user_id=target.user_id,recipient_chat_id=target.telegram_user_id,recipient_bot_id=target.telegram_link_bot_id
 WHERE id=e.id RETURNING * INTO e;
 RETURN pg_catalog.jsonb_build_object('id',e.id,'attempt_id',e.attempt_id,'account_label',e.account_label,'occurred_at',e.occurred_at,
 'address',e.address,'device',e.device,'is_test',e.is_test,'chat_id',e.recipient_chat_id::text,'bot_id',e.recipient_bot_id);
END $$;
REVOKE ALL ON FUNCTION public.claim_admin_login_alert_v1() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_admin_login_alert_v1() TO service_role;

CREATE FUNCTION public.finish_admin_login_alert_v1(event_id uuid, claim_id uuid, outcome text, provider_message_id bigint DEFAULT NULL, retry_after_seconds integer DEFAULT 300) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE n integer;
BEGIN
 IF retry_after_seconds IS NULL OR retry_after_seconds<0 OR retry_after_seconds>31536000 THEN RAISE EXCEPTION 'invalid_retry_delay'; END IF;
 IF outcome NOT IN('sent','rejected','uncertain','not_dispatched') OR (outcome='sent' AND provider_message_id IS NULL)
 THEN RAISE EXCEPTION 'invalid_delivery_outcome'; END IF;
 UPDATE private.admin_login_alert_outbox SET
 status=CASE WHEN outcome='sent' THEN 'sent' WHEN outcome IN('rejected','not_dispatched') AND NOT is_test THEN 'pending' ELSE 'uncertain' END,
 next_attempt_at=now()+pg_catalog.make_interval(secs=>greatest(retry_after_seconds,300*least(attempts,288))),
 message_id=CASE WHEN outcome='sent' THEN provider_message_id ELSE NULL END,
 completed_at=CASE WHEN outcome='sent' THEN now() ELSE NULL END,result_code=outcome
 WHERE id=event_id AND attempt_id=claim_id AND status IN('dispatching','uncertain');
 GET DIAGNOSTICS n=ROW_COUNT; RETURN n=1;
END $$;
REVOKE ALL ON FUNCTION public.finish_admin_login_alert_v1(uuid,uuid,text,bigint,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.finish_admin_login_alert_v1(uuid,uuid,text,bigint,integer) TO service_role;

CREATE FUNCTION public.enqueue_admin_login_alert_check_v1() RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE n integer;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.admin_login_alert_config) THEN RAISE EXCEPTION 'not_activated'; END IF;
 INSERT INTO private.admin_login_alert_outbox(account_label,occurred_at,address,device,is_test)
 VALUES('Уведомления администратора',now(),'не применяется','проверка доставки',true) ON CONFLICT DO NOTHING;
 GET DIAGNOSTICS n=ROW_COUNT; RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.enqueue_admin_login_alert_check_v1() FROM PUBLIC,anon,authenticated,service_role;
-- Remove inherited default grants as well as the usual API roles.
DO $acl$
DECLARE a record;
BEGIN
 FOR a IN SELECT c.oid::regclass obj,x.grantee FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
 WHERE c.relnamespace='private'::regnamespace AND c.relname IN('admin_login_alert_config','admin_login_alert_known','admin_login_alert_outbox') AND x.grantee<>c.relowner
 LOOP EXECUTE format('REVOKE ALL ON TABLE %s FROM %s',a.obj,CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END); END LOOP;
 FOR a IN SELECT p.oid::regprocedure obj,x.grantee FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) x
 WHERE p.pronamespace='public'::regnamespace AND p.proname IN('collect_admin_login_alerts_v1','activate_admin_login_alerts_v1','claim_admin_login_alert_v1','finish_admin_login_alert_v1','enqueue_admin_login_alert_check_v1') AND x.grantee<>p.proowner
 LOOP EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s',a.obj,CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END); END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION public.claim_admin_login_alert_v1(),public.finish_admin_login_alert_v1(uuid,uuid,text,bigint,integer) TO service_role;
DO $$
BEGIN
 IF current_user<>'postgres' THEN RAISE EXCEPTION 'postgres_required'; END IF;
 IF EXISTS(SELECT 1 FROM cron.job WHERE jobname='admin-login-alert-collect-v1') THEN RAISE EXCEPTION 'collector_job_conflict'; END IF;
 PERFORM cron.schedule('admin-login-alert-collect-v1','* * * * *','SELECT public.collect_admin_login_alerts_v1();');
END $$;
