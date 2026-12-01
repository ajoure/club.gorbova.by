-- Historical participation is owner-attested history, never a payment or access grant.
-- Application roles cannot alter confirmations or their append-only audit directly.
DO $baseline$ BEGIN
 IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='public.zg27_purchase_eligibility_v1(uuid,uuid)'::regprocedure)
 IS DISTINCT FROM '3057511100205d47099c3d63330abeee' THEN RAISE EXCEPTION 'cb_participation_eligibility_baseline_drift'; END IF;
END $baseline$;
CREATE TABLE private.historical_cb_participation_confirmations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES auth.users(id),
 profile_id uuid NOT NULL REFERENCES public.profiles(id),
 product_id uuid NOT NULL REFERENCES public.products_v2(id) CHECK(product_id IN(
 '7101ed3c-7839-4a74-ad95-aa0660369b22','3e43fb28-8322-41bc-bfee-714731bdc630',
 '2b7bf6d4-ad8d-46ad-9399-7f96c307c596','87a8870f-d426-419a-9f15-faa76c3f2be3')),
 operation_key text NOT NULL UNIQUE CHECK(length(operation_key) BETWEEN 16 AND 128),
 evidence_ref text NOT NULL CHECK(length(evidence_ref) BETWEEN 16 AND 512),
 approval_ref text NOT NULL CHECK(length(approval_ref) BETWEEN 8 AND 256),
 operator_ref text NOT NULL CHECK(length(operator_ref) BETWEEN 1 AND 96),
 confirmed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 revoked_at timestamptz CHECK(revoked_at>=confirmed_at)
);
CREATE UNIQUE INDEX historical_cb_participation_one_active
 ON private.historical_cb_participation_confirmations(user_id,product_id) WHERE revoked_at IS NULL;
CREATE TABLE private.historical_cb_participation_audit (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 confirmation_id uuid NOT NULL REFERENCES private.historical_cb_participation_confirmations(id),
 operation_key text NOT NULL UNIQUE,
 event text NOT NULL CHECK(event IN('confirm','revoke')),
 evidence_ref text NOT NULL,
 approval_ref text NOT NULL,
 operator_ref text NOT NULL,
 snapshot jsonb NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE private.historical_cb_participation_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.historical_cb_participation_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.historical_cb_participation_confirmations,private.historical_cb_participation_audit FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.guard_historical_cb_participation_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$ BEGIN
 IF TG_TABLE_NAME='historical_cb_participation_confirmations' AND TG_OP='UPDATE'
 AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
 AND (to_jsonb(OLD)-'revoked_at')=(to_jsonb(NEW)-'revoked_at') THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'historical_cb_participation_immutable';
END $$;
REVOKE ALL ON FUNCTION private.guard_historical_cb_participation_mutation() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER historical_cb_participation_immutable BEFORE UPDATE OR DELETE
 ON private.historical_cb_participation_confirmations FOR EACH ROW EXECUTE FUNCTION private.guard_historical_cb_participation_mutation();
CREATE TRIGGER historical_cb_participation_audit_append_only BEFORE UPDATE OR DELETE
 ON private.historical_cb_participation_audit FOR EACH ROW EXECUTE FUNCTION private.guard_historical_cb_participation_mutation();

CREATE FUNCTION public.has_confirmed_historical_cb_participation_v1(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT p_user_id IS NOT NULL AND EXISTS(
 SELECT 1 FROM private.historical_cb_participation_confirmations c
 JOIN public.profiles p ON p.id=c.profile_id AND p.user_id=c.user_id
 WHERE c.user_id=p_user_id AND c.revoked_at IS NULL
 AND EXISTS(SELECT 1 FROM private.historical_cb_participation_audit a
 WHERE a.confirmation_id=c.id AND a.event='confirm' AND a.operation_key=c.operation_key
 AND a.snapshot=to_jsonb(c) AND a.evidence_ref=c.evidence_ref AND a.approval_ref=c.approval_ref AND a.operator_ref=c.operator_ref));
$$;
CREATE FUNCTION public.record_historical_cb_participation_v1(
 p_operation_key text,p_user_id uuid,p_profile_id uuid,p_product_id uuid,
 p_evidence_ref text,p_approval_ref text,p_operator_ref text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.historical_cb_participation_confirmations; BEGIN
 IF p_operation_key IS NULL OR length(btrim(p_operation_key)) NOT BETWEEN 16 AND 128
 OR p_evidence_ref IS NULL OR length(btrim(p_evidence_ref)) NOT BETWEEN 16 AND 512
 OR p_approval_ref IS NULL OR length(btrim(p_approval_ref)) NOT BETWEEN 8 AND 256
 OR p_operator_ref IS NULL OR length(btrim(p_operator_ref)) NOT BETWEEN 1 AND 96
 OR p_user_id IS NULL OR p_profile_id IS NULL OR p_product_id IS NULL
 THEN RAISE EXCEPTION 'invalid_cb_participation_input'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_operation_key,0));
 SELECT * INTO c FROM private.historical_cb_participation_confirmations WHERE operation_key=p_operation_key;
 IF FOUND THEN
 IF (c.user_id,c.profile_id,c.product_id,c.evidence_ref,c.approval_ref,c.operator_ref)
 IS DISTINCT FROM (p_user_id,p_profile_id,p_product_id,p_evidence_ref,p_approval_ref,p_operator_ref)
 THEN RAISE EXCEPTION 'cb_participation_idempotency_conflict'; END IF;
 RETURN jsonb_build_object('id',c.id,'created',false,'revoked',c.revoked_at IS NOT NULL); END IF;
 PERFORM 1 FROM public.profiles WHERE id=p_profile_id AND user_id=p_user_id FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'cb_participation_identity_mismatch'; END IF;
 INSERT INTO private.historical_cb_participation_confirmations(user_id,profile_id,product_id,operation_key,evidence_ref,approval_ref,operator_ref)
 VALUES(p_user_id,p_profile_id,p_product_id,p_operation_key,p_evidence_ref,p_approval_ref,p_operator_ref) RETURNING * INTO c;
 INSERT INTO private.historical_cb_participation_audit(confirmation_id,operation_key,event,evidence_ref,approval_ref,operator_ref,snapshot)
 VALUES(c.id,p_operation_key,'confirm',p_evidence_ref,p_approval_ref,p_operator_ref,to_jsonb(c));
 RETURN jsonb_build_object('id',c.id,'created',true,'revoked',false);
END $$;
CREATE FUNCTION public.revoke_historical_cb_participation_v1(
 p_id uuid,p_operation_key text,p_evidence_ref text,p_approval_ref text,p_operator_ref text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.historical_cb_participation_confirmations; a private.historical_cb_participation_audit; BEGIN
 IF p_id IS NULL OR p_operation_key IS NULL OR length(btrim(p_operation_key)) NOT BETWEEN 16 AND 128
 OR p_evidence_ref IS NULL OR length(btrim(p_evidence_ref)) NOT BETWEEN 16 AND 512
 OR p_approval_ref IS NULL OR length(btrim(p_approval_ref)) NOT BETWEEN 8 AND 256
 OR p_operator_ref IS NULL OR length(btrim(p_operator_ref)) NOT BETWEEN 1 AND 96
 THEN RAISE EXCEPTION 'invalid_cb_participation_input'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_operation_key,0));
 SELECT * INTO a FROM private.historical_cb_participation_audit WHERE operation_key=p_operation_key;
 IF FOUND THEN
 IF (a.confirmation_id,a.event,a.evidence_ref,a.approval_ref,a.operator_ref)
 IS DISTINCT FROM(p_id,'revoke',p_evidence_ref,p_approval_ref,p_operator_ref)
 THEN RAISE EXCEPTION 'cb_participation_idempotency_conflict'; END IF;
 RETURN jsonb_build_object('id',p_id,'revoked',true,'created',false); END IF;
 SELECT * INTO c FROM private.historical_cb_participation_confirmations WHERE id=p_id FOR UPDATE;
 IF NOT FOUND OR c.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'cb_participation_revoke_state_drift'; END IF;
 UPDATE private.historical_cb_participation_confirmations SET revoked_at=statement_timestamp() WHERE id=p_id RETURNING * INTO c;
 INSERT INTO private.historical_cb_participation_audit(confirmation_id,operation_key,event,evidence_ref,approval_ref,operator_ref,snapshot)
 VALUES(p_id,p_operation_key,'revoke',p_evidence_ref,p_approval_ref,p_operator_ref,to_jsonb(c));
 RETURN jsonb_build_object('id',p_id,'revoked',true,'created',true);
END $$;
REVOKE ALL ON FUNCTION public.has_confirmed_historical_cb_participation_v1(uuid),
 public.record_historical_cb_participation_v1(text,uuid,uuid,uuid,text,text,text),
 public.revoke_historical_cb_participation_v1(uuid,text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.has_confirmed_historical_cb_participation_v1(uuid),
 public.record_historical_cb_participation_v1(text,uuid,uuid,uuid,text,text,text),
 public.revoke_historical_cb_participation_v1(uuid,text,text,text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.zg27_purchase_eligibility_v1(p_user_id uuid,p_product_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $fn$
WITH scope(id,kind) AS (VALUES
 ('7101ed3c-7839-4a74-ad95-aa0660369b22'::uuid,'cb'),
 ('3e43fb28-8322-41bc-bfee-714731bdc630'::uuid,'cb'),
 ('2b7bf6d4-ad8d-46ad-9399-7f96c307c596'::uuid,'cb'),
 ('87a8870f-d426-419a-9f15-faa76c3f2be3'::uuid,'cb'),
 ('73c29914-63a3-4f4f-ac42-9f5287e58696'::uuid,'zg')
), profiles AS (
 SELECT p.id FROM public.profiles p WHERE p.user_id=p_user_id
), candidate_orders AS (
 SELECT o.*,s.kind FROM public.orders_v2 o JOIN scope s ON s.id=o.product_id
 WHERE p_user_id IS NOT NULL AND (o.user_id=p_user_id OR o.profile_id IN(SELECT id FROM profiles))
   AND o.is_deleted IS NOT TRUE AND o.status::text='paid' AND NOT coalesce(o.is_trial,false)
   AND coalesce(o.meta->>'financial_kind','') NOT IN('gift','test','sandbox','referral_redemption')
   AND coalesce(o.meta->>'is_test','false')<>'true' AND coalesce(o.meta->>'is_gift','false')<>'true'
   AND coalesce(o.meta->>'prior_purchase_verification','')<>'rejected'
   AND coalesce(o.meta->>'rejected_by_patch','false')<>'true'
   AND NOT coalesce(o.meta,'{}'::jsonb)?'rejected_at'
   AND coalesce(o.purchase_snapshot->>'historical_purchase_type',o.meta->>'historical_purchase_type','')
       NOT IN('module_only_standalone','module_child_purchase','module_purchase')
   AND NOT EXISTS(SELECT 1 FROM public.payments_v2 pm WHERE pm.order_id=o.id AND pm.is_deleted IS NOT TRUE
     AND (pm.status::text='refunded' OR coalesce(pm.refunded_amount,0)>0 OR pm.transaction_type='refund'))
), paid_proofs AS (
 SELECT o.id,o.kind FROM candidate_orders o WHERE
  (o.final_price>0 AND (SELECT coalesce(sum(pm.amount),0) FROM public.payments_v2 pm
    WHERE pm.order_id=o.id AND pm.is_deleted IS NOT TRUE AND pm.status::text='succeeded'
      AND pm.amount>0 AND pm.currency=o.currency)>=o.final_price)
  OR (o.deal_date IS NOT NULL AND (
    (o.meta->>'import_source'='patch4' AND nullif(o.meta->>'gc_deal_id','') IS NOT NULL)
    OR (o.meta->>'import_source'='csv_active_import' AND nullif(o.meta->>'source_file','') IS NOT NULL AND o.meta?'source_row_num')
    OR (o.meta->>'import_source'='revision_7101ed3c' AND o.product_id='7101ed3c-7839-4a74-ad95-aa0660369b22'::uuid)
  ))
), enrollments AS (
 -- Protected canonical enrollment records include old imported rows without metadata.
 -- A derived module/Business grant is not an enrollment in the full course.
 SELECT s.kind FROM public.entitlements e JOIN scope s ON
   e.product_id=s.id OR (e.product_id IS NULL AND EXISTS(SELECT 1 FROM public.products_v2 p WHERE p.id=s.id AND p.code=e.product_code))
 WHERE p_user_id IS NOT NULL AND (e.user_id=p_user_id OR e.profile_id IN(SELECT id FROM profiles))
   AND e.status IN('active','expired')
   AND coalesce(e.meta->>'is_test','false')<>'true'
   AND coalesce(e.meta->>'historical_purchase_type','') NOT IN('module_only_standalone','module_child_purchase','module_purchase')
   AND coalesce(e.meta->>'source_type','') NOT IN('trial','test','sandbox')
   AND (coalesce(e.meta->>'granted_by','')<>'rule_engine_product_access'
     OR (e.meta->>'historical_purchase_type'='base_tariff_purchase'
       AND EXISTS(SELECT 1 FROM paid_proofs pp WHERE pp.id::text=e.meta->>'prior_purchase_order_id' AND pp.kind=s.kind)))
   AND (e.order_id IS NULL OR EXISTS(SELECT 1 FROM public.orders_v2 o WHERE o.id=e.order_id
     AND o.is_deleted IS NOT TRUE AND o.status::text IN('paid','partial')
       AND coalesce(o.meta->>'is_test','false')<>'true' AND NOT coalesce(o.is_trial,false)
       AND coalesce(o.meta->>'prior_purchase_verification','')<>'rejected'))
   AND NOT EXISTS(SELECT 1 FROM public.payments_v2 pm WHERE pm.order_id=e.order_id AND pm.is_deleted IS NOT TRUE
     AND (pm.status::text='refunded' OR coalesce(pm.refunded_amount,0)>0 OR pm.transaction_type='refund'))
 UNION ALL
 SELECT s.kind FROM public.subscriptions_v2 sub JOIN scope s ON s.id=sub.product_id
 LEFT JOIN public.orders_v2 o ON o.id=sub.order_id
 WHERE p_user_id IS NOT NULL AND (sub.user_id=p_user_id OR sub.profile_id IN(SELECT id FROM profiles))
   AND sub.status::text IN('active','expired','superseded') AND NOT coalesce(sub.is_trial,false)
   AND sub.access_start_at IS NOT NULL AND sub.access_start_at<=statement_timestamp()
   AND coalesce(sub.meta->>'is_test','false')<>'true'
   AND coalesce(sub.meta->>'source_type','') NOT IN('trial','test','sandbox','rule_engine')
   AND coalesce(sub.meta->>'historical_purchase_type',o.purchase_snapshot->>'historical_purchase_type',o.meta->>'historical_purchase_type','')
       NOT IN('module_only_standalone','module_child_purchase','module_purchase')
   AND (sub.order_id IS NULL OR (o.id IS NOT NULL AND o.is_deleted IS NOT TRUE
     AND o.status::text IN('paid','partial')
     AND NOT coalesce(o.is_trial,false) AND coalesce(o.meta->>'is_test','false')<>'true'
     AND coalesce(o.meta->>'prior_purchase_verification','')<>'rejected'))
   AND NOT EXISTS(SELECT 1 FROM public.payments_v2 pm WHERE pm.order_id=sub.order_id AND pm.is_deleted IS NOT TRUE
     AND (pm.status::text='refunded' OR coalesce(pm.refunded_amount,0)>0 OR pm.transaction_type='refund'))
), evidence AS (
 SELECT kind FROM paid_proofs UNION ALL SELECT kind FROM enrollments
 UNION ALL SELECT 'cb' WHERE public.has_confirmed_historical_cb_participation_v1(p_user_id)
), result AS (
 SELECT EXISTS(SELECT 1 FROM evidence WHERE kind='cb') AS cb,
        EXISTS(SELECT 1 FROM evidence WHERE kind='zg') AS zg
)
SELECT jsonb_build_object(
 'eligible',p_product_id='e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid AND p_user_id IS NOT NULL AND cb,
 'category',CASE WHEN p_product_id IS DISTINCT FROM 'e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid OR p_user_id IS NULL OR NOT cb
   THEN 'not_eligible' WHEN zg THEN 'repeat' ELSE 'first' END,
 'policy_version','zg27-v1') FROM result;
$fn$;
-- CREATE OR REPLACE preserves the eligibility OID, owner and existing ACL.
DO $post$ BEGIN
 IF EXISTS(SELECT 1 FROM private.historical_cb_participation_confirmations)
 OR EXISTS(SELECT 1 FROM private.historical_cb_participation_audit)
 OR has_function_privilege('authenticated','public.has_confirmed_historical_cb_participation_v1(uuid)','EXECUTE')
 OR has_function_privilege('anon','public.record_historical_cb_participation_v1(text,uuid,uuid,uuid,text,text,text)','EXECUTE')
 THEN RAISE EXCEPTION 'cb_participation_postcondition_failed'; END IF;
END $post$;
