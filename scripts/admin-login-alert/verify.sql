DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM admin_login_alert_config) THEN RAISE EXCEPTION 'unexpected activation'; END IF;
 IF collect_admin_login_alerts_v1()<>0 THEN RAISE EXCEPTION 'unconfigured collector'; END IF;
 BEGIN
  PERFORM activate_admin_login_alerts_v1((SELECT id FROM fixture_users WHERE n=3));
  RAISE EXCEPTION 'invalid recipient accepted';
 EXCEPTION WHEN OTHERS THEN IF SQLERRM<>'recipient_binding_not_unique' THEN RAISE; END IF; END;
 PERFORM activate_admin_login_alerts_v1((SELECT id FROM fixture_users WHERE n=1));
 IF (SELECT count(*) FROM admin_login_alert_known)<>2 OR (SELECT count(*) FROM admin_login_alert_outbox)<>0 THEN RAISE EXCEPTION 'baseline'; END IF;
 IF collect_admin_login_alerts_v1()<>0 THEN RAISE EXCEPTION 'baseline replay'; END IF;
END $$;
-- Same pair, different address, different device, null metadata and non-admin.
INSERT INTO auth.sessions(user_id,ip,user_agent) SELECT id,'192.0.2.1','fixture-baseline' FROM fixture_users;
INSERT INTO auth.sessions(user_id,ip,user_agent,created_at) SELECT id,'192.0.2.2','fixture-baseline',now()-interval '1 day' FROM fixture_users;
INSERT INTO auth.sessions(user_id,ip,user_agent) SELECT id,'192.0.2.1','fixture-new-device' FROM fixture_users;
INSERT INTO auth.sessions(user_id) SELECT id FROM fixture_users;
DO $$ BEGIN
 IF collect_admin_login_alerts_v1()<>6 THEN RAISE EXCEPTION 'new combinations'; END IF;
 IF collect_admin_login_alerts_v1()<>0 THEN RAISE EXCEPTION 'duplicate combinations'; END IF;
 IF EXISTS(SELECT * FROM auth.users EXCEPT SELECT * FROM fixture_snapshot) THEN RAISE EXCEPTION 'auth changed'; END IF;
END $$;
DO $$ DECLARE owner_id uuid; role_id uuid; BEGIN
 SELECT id INTO owner_id FROM fixture_users WHERE n=1;
 DELETE FROM user_roles_v2 WHERE user_id=owner_id RETURNING user_roles_v2.role_id INTO role_id;
 IF claim_admin_login_alert_v1()->>'blocked'<>'recipient_unavailable' THEN RAISE EXCEPTION 'lost role ignored'; END IF;
 INSERT INTO user_roles_v2 VALUES(owner_id,role_id);
 UPDATE profiles SET telegram_link_status='inactive' WHERE user_id=owner_id;
 IF claim_admin_login_alert_v1()->>'blocked'<>'recipient_unavailable' THEN RAISE EXCEPTION 'lost binding ignored'; END IF;
 UPDATE profiles SET telegram_link_status='active' WHERE user_id=owner_id;
 IF EXISTS(SELECT 1 FROM private.admin_login_alert_outbox WHERE status<>'pending') THEN RAISE EXCEPTION 'blocked event claimed'; END IF;
END $$;
CREATE TABLE fixture_claim AS SELECT claim_admin_login_alert_v1() e;
DO $$ BEGIN
 IF (SELECT count(*) FROM admin_login_alert_outbox WHERE status='dispatching')<>1 THEN RAISE EXCEPTION 'claim'; END IF;
 IF NOT finish_admin_login_alert_v1((SELECT (e->>'id')::uuid FROM fixture_claim),(SELECT (e->>'attempt_id')::uuid FROM fixture_claim),'rejected',NULL,600) THEN RAISE EXCEPTION 'reject'; END IF;
 IF NOT EXISTS(SELECT 1 FROM private.admin_login_alert_outbox WHERE id=(SELECT (e->>'id')::uuid FROM fixture_claim) AND next_attempt_at>=now()+interval '600 seconds') THEN RAISE EXCEPTION 'retry after'; END IF;
 IF finish_admin_login_alert_v1((SELECT (e->>'id')::uuid FROM fixture_claim),gen_random_uuid(),'sent',1) THEN RAISE EXCEPTION 'wrong claim'; END IF;
END $$;
-- Only this retained event is due; retry then confirm receipt exactly once.
UPDATE admin_login_alert_outbox SET next_attempt_at=now()+interval '1 day';
UPDATE admin_login_alert_outbox SET next_attempt_at=now() WHERE id=(SELECT (e->>'id')::uuid FROM fixture_claim);
UPDATE fixture_claim SET e=claim_admin_login_alert_v1();
DO $$ BEGIN
 IF NOT finish_admin_login_alert_v1((SELECT (e->>'id')::uuid FROM fixture_claim),(SELECT (e->>'attempt_id')::uuid FROM fixture_claim),'sent',100) THEN RAISE EXCEPTION 'receipt'; END IF;
 IF finish_admin_login_alert_v1((SELECT (e->>'id')::uuid FROM fixture_claim),(SELECT (e->>'attempt_id')::uuid FROM fixture_claim),'rejected') THEN RAISE EXCEPTION 'sent replay'; END IF;
END $$;
UPDATE admin_login_alert_outbox SET next_attempt_at=now() WHERE status='pending';
UPDATE fixture_claim SET e=claim_admin_login_alert_v1();
UPDATE admin_login_alert_outbox SET claimed_at=now()-interval '11 minutes' WHERE status='dispatching';
SELECT claim_admin_login_alert_v1() IS NOT NULL;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM admin_login_alert_outbox WHERE id=(SELECT (e->>'id')::uuid FROM fixture_claim) AND status='uncertain') THEN RAISE EXCEPTION 'lost uncertainty'; END IF;
 IF enqueue_admin_login_alert_check_v1()<>1 OR enqueue_admin_login_alert_check_v1()<>0 THEN RAISE EXCEPTION 'test dedup'; END IF;
 IF EXISTS(SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.relname LIKE 'admin_login_alert_%' AND c.relkind='r' AND a.grantee<>c.relowner) THEN RAISE EXCEPTION 'table ACL'; END IF;
 IF NOT has_function_privilege('fixture_default_executor','claim_admin_login_alert_v1()','execute') OR has_function_privilege('authenticated','claim_admin_login_alert_v1()','execute') OR has_function_privilege('service_role','collect_admin_login_alerts_v1()','execute') THEN RAISE EXCEPTION 'function ACL'; END IF;
END $$;

UPDATE private.admin_login_alert_outbox SET next_attempt_at=now()+interval '1 day' WHERE NOT is_test;
UPDATE fixture_claim SET e=claim_admin_login_alert_v1();
DO $$ BEGIN
 IF (SELECT e->>'is_test' FROM fixture_claim)<>'true' THEN RAISE EXCEPTION 'check claim'; END IF;
 PERFORM finish_admin_login_alert_v1((SELECT (e->>'id')::uuid FROM fixture_claim),(SELECT (e->>'attempt_id')::uuid FROM fixture_claim),'rejected');
 IF NOT EXISTS(SELECT 1 FROM private.admin_login_alert_outbox WHERE is_test AND status='uncertain' AND attempts=1) THEN RAISE EXCEPTION 'check retry forbidden'; END IF;
END $$;
