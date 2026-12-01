-- Explicit owner-approved transfer of existing audited, exact-lesson credits.
-- Original corrections, their audit, payments, orders and subscriptions are immutable here.
DO $baseline$ BEGIN
 IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='private.club_paid_lesson_claim_valid(private.club_paid_lesson_corrections)'::regprocedure) IS DISTINCT FROM '482a569569022edc2a1ad6481313452c'
 OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='private.club_paid_lesson_claim_valid_legacy(private.club_paid_lesson_corrections)'::regprocedure) IS DISTINCT FROM 'c930d75b027f5c2b74f16aa021bce680'
 OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='private.club_paid_receipt_valid(private.club_paid_lesson_corrections)'::regprocedure) IS DISTINCT FROM '056c6cac4337ee3c5fedb40dd3909f81'
 THEN RAISE EXCEPTION 'credit_transfer_verifier_baseline_drift'; END IF;
END $baseline$;
CREATE TABLE private.club_paid_credit_transfers (
 correction_key uuid PRIMARY KEY REFERENCES private.club_paid_lesson_corrections(correction_key),
 current_subscription_id uuid NOT NULL REFERENCES public.subscriptions_v2(id),
 current_payment_id uuid NOT NULL REFERENCES public.payments_v2(id),
 valid_until timestamptz NOT NULL,
 original_claim jsonb NOT NULL,
 historical_snapshot jsonb NOT NULL,
 application_snapshot jsonb NOT NULL,
 source_fingerprint text NOT NULL CHECK(source_fingerprint ~ '^[0-9a-f]{32}$'),
 evidence_ref text NOT NULL CHECK(length(evidence_ref) BETWEEN 16 AND 256),
 operator_ref text NOT NULL CHECK(length(operator_ref) BETWEEN 1 AND 96),
 recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 revoked_at timestamptz
);
ALTER TABLE private.club_paid_credit_transfers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.club_paid_credit_transfers FROM PUBLIC,anon,authenticated,service_role;

-- Cover explicit refund references AND legacy reversals on the credit's Club or consultation order.
CREATE FUNCTION private.club_credit_reversals(pay uuid,sub uuid)
RETURNS SETOF public.payments_v2 LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT p.* FROM public.payments_v2 p WHERE p.reference_payment_id=pay
 OR (p.order_id IN(SELECT q.order_id FROM public.payments_v2 q WHERE q.id=pay UNION SELECT s.order_id FROM public.subscriptions_v2 s WHERE s.id=sub)
 AND lower(btrim(p.transaction_type)) IN('refund','возврат','возврат средств','chargeback','чарджбэк'))
$$;
-- Include separate refunds and the original audit, not just refunded_amount.
CREATE FUNCTION private.club_credit_history(c private.club_paid_lesson_corrections)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT jsonb_build_object(
  'subscription',(SELECT jsonb_build_array(s.id,s.user_id,s.profile_id,s.product_id,s.tariff_id,s.order_id,s.status,s.is_trial,s.access_start_at,s.access_end_at) FROM public.subscriptions_v2 s WHERE s.id=c.source_subscription_id),
  'payment',(SELECT jsonb_build_array(p.id,p.user_id,p.profile_id,p.order_id,p.status,p.currency,p.amount,p.refunded_amount,p.transaction_type,p.is_deleted,p.paid_at,p.reference_payment_id) FROM public.payments_v2 p WHERE p.id=c.source_payment_id),
  'reversals',(SELECT coalesce(jsonb_agg(jsonb_build_array(p.id,p.user_id,p.profile_id,p.order_id,p.status,p.currency,p.amount,p.refunded_amount,p.transaction_type,p.is_deleted,p.paid_at,p.reference_payment_id) ORDER BY p.id),'[]'::jsonb) FROM private.club_credit_reversals(c.source_payment_id,c.source_subscription_id) p),
  'audit',(SELECT to_jsonb(a) FROM private.club_paid_lesson_correction_audit a WHERE a.correction_key=c.correction_key))
$$;
CREATE FUNCTION private.club_credit_current(s uuid,pay uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT jsonb_build_object(
 'subscription',(SELECT jsonb_build_array(q.id,q.user_id,q.profile_id,q.product_id,q.tariff_id,q.order_id,q.status,q.is_trial,q.access_start_at,q.access_end_at) FROM public.subscriptions_v2 q WHERE q.id=s),
 'payment',(SELECT jsonb_build_array(p.id,p.user_id,p.profile_id,p.order_id,p.status,p.currency,p.amount,p.refunded_amount,p.transaction_type,p.is_deleted,p.paid_at,p.reference_payment_id) FROM public.payments_v2 p WHERE p.id=pay),
 'order',(SELECT jsonb_build_array(o.id,o.user_id,o.profile_id,o.product_id,o.tariff_id,o.status,o.final_price,o.currency,o.is_trial,o.is_deleted) FROM public.orders_v2 o JOIN public.subscriptions_v2 q ON q.order_id=o.id WHERE q.id=s))
$$;
CREATE FUNCTION private.club_credit_transfer_valid(c private.club_paid_lesson_corrections,x private.club_paid_credit_transfers)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
 WITH RECURSIVE chain AS(
 SELECT m.id,m.parent_module_id,m.product_id,m.is_active,ARRAY[m.id] seen FROM public.training_modules m JOIN public.training_lessons l ON l.module_id=m.id WHERE l.id=c.lesson_id
 UNION ALL SELECT m.id,m.parent_module_id,m.product_id,m.is_active,a.seen||m.id FROM public.training_modules m JOIN chain a ON m.id=a.parent_module_id WHERE NOT m.id=ANY(a.seen) AND cardinality(a.seen)<12)
 SELECT coalesce(x.correction_key=c.correction_key AND c.revoked_at IS NULL AND x.revoked_at IS NULL
 AND x.valid_until>now() AND x.original_claim=to_jsonb(c)
 AND x.historical_snapshot=private.club_credit_history(c)
 AND c.historical_subscription_id IS NULL AND c.historical_order_id IS NULL AND c.current_payment_id IS NULL AND c.current_order_id IS NULL AND c.receipt_lineage_hash IS NULL
 AND EXISTS(
 SELECT 1 FROM public.profiles p
 JOIN private.club_paid_lesson_correction_audit a ON a.correction_key=c.correction_key
 JOIN public.subscriptions_v2 h ON h.id=c.source_subscription_id
 JOIN public.subscriptions_v2 s ON s.id=x.current_subscription_id
 JOIN public.payments_v2 hp ON hp.id=c.source_payment_id
 JOIN public.payments_v2 cp ON cp.id=x.current_payment_id
 JOIN public.orders_v2 o ON o.id=s.order_id
 JOIN public.training_lessons l ON l.id=c.lesson_id
 JOIN public.access_rules r ON r.id=c.rule_id
 WHERE p.id=c.profile_id AND p.user_id=c.user_id
 -- Only an existing legacy correction with its original, exact audit can transfer.
 AND (a.snapshot=to_jsonb(c) OR a.snapshot=to_jsonb(c)-ARRAY['historical_subscription_id','historical_order_id','current_payment_id','current_order_id','receipt_lineage_hash']) AND a.evidence_ref=c.evidence_ref AND a.operator_ref=c.operator_ref
 AND h.id<>s.id AND hp.id<>cp.id
 AND h.user_id=p.user_id AND h.profile_id=p.id AND s.user_id=p.user_id AND s.profile_id=p.id
 AND h.product_id='11c9f1b8-0355-4753-bd74-40b42aa53616'::uuid AND s.product_id=h.product_id
 AND h.tariff_id=c.tariff_id AND s.tariff_id=c.tariff_id
 AND h.status::text='superseded' AND NOT coalesce(h.is_trial,false)
 AND h.access_end_at=c.valid_until AND h.access_end_at<=now()
 AND h.access_start_at<(c.deal_month||'-01')::date+interval '1 month' AND h.access_end_at>(c.deal_month||'-01')::date
 -- Historical consultation credit is evidenced as a credit, never relabelled as a Club payment.
 AND hp.profile_id=p.id AND hp.user_id=p.user_id AND hp.status::text='succeeded' AND hp.currency='BYN'
 AND hp.transaction_type='payment' AND NOT coalesce(hp.is_deleted,false)
 AND coalesce(hp.refunded_amount,0)>=0 AND hp.amount-greatest(coalesce(hp.refunded_amount,0),coalesce((SELECT sum(abs(z.amount)) FROM private.club_credit_reversals(hp.id,h.id) z WHERE NOT coalesce(z.is_deleted,false) AND lower(z.status::text) IN('succeeded','refunded','partially_refunded','chargeback')),0))>=c.agreement_amount
 AND s.status::text='active' AND NOT coalesce(s.is_trial,false) AND s.access_start_at<=now() AND s.access_end_at>now()
 AND x.valid_until<=s.access_end_at AND x.valid_until>c.valid_until
 AND o.user_id=p.user_id AND o.profile_id=p.id AND o.product_id=s.product_id AND o.tariff_id=c.tariff_id
 AND o.status::text='paid' AND NOT coalesce(o.is_deleted,false) AND NOT coalesce(o.is_trial,false) AND o.currency='BYN' AND o.final_price>0
 AND cp.user_id=p.user_id AND cp.profile_id=p.id AND cp.order_id=o.id
 AND cp.status::text='succeeded' AND cp.currency='BYN' AND private.club_receipt_payment_kind(cp.transaction_type)
 AND NOT coalesce(cp.is_deleted,false) AND coalesce(cp.refunded_amount,0)=0 AND cp.amount>=o.final_price
 AND cp.paid_at>=s.access_start_at AND cp.paid_at<s.access_end_at AND cp.paid_at<=now()
 AND NOT EXISTS(SELECT 1 FROM private.club_credit_reversals(cp.id,s.id) rev WHERE NOT coalesce(rev.is_deleted,false) AND lower(rev.status::text) NOT IN('failed','canceled','cancelled'))
 AND (SELECT count(*) FROM public.subscriptions_v2 q WHERE q.order_id=s.order_id AND q.user_id=p.user_id AND q.profile_id=p.id AND q.product_id=s.product_id AND q.tariff_id=s.tariff_id AND q.status::text='active' AND q.access_start_at<=now() AND q.access_end_at>now())=1
 AND l.is_active AND left(l.content_month::text,7)=c.deal_month AND public.training_release_guard(l.id)
 AND r.is_active AND r.grant_target_type='training_content' AND r.product_id=s.product_id AND r.tariff_id=s.tariff_id
 AND r.target_ref IN(SELECT id::text FROM chain WHERE parent_module_id IS NULL)
 AND EXISTS(SELECT 1 FROM chain WHERE parent_module_id IS NULL AND product_id=s.product_id)
 AND NOT EXISTS(SELECT 1 FROM chain WHERE is_active IS NOT TRUE)
 AND private.club_month_rule_allows_lesson(r.conditions,l.id,l.module_id)
 AND (SELECT count(*) FROM public.access_rules ar WHERE ar.is_active AND ar.product_id=s.product_id AND ar.tariff_id=s.tariff_id AND ar.grant_target_type='training_content' AND ar.target_ref IN(SELECT id::text FROM chain WHERE parent_module_id IS NULL) AND private.club_month_rule_allows_lesson(ar.conditions,l.id,l.module_id))=1
 ),false)
$$;
-- Preserve both frozen validators byte-for-byte; only route an explicitly stored transfer.
CREATE OR REPLACE FUNCTION private.club_paid_lesson_claim_valid(c private.club_paid_lesson_corrections)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT CASE WHEN EXISTS(SELECT 1 FROM private.club_paid_credit_transfers x WHERE x.correction_key=c.correction_key)
 THEN coalesce((SELECT private.club_credit_transfer_valid(c,x) FROM private.club_paid_credit_transfers x WHERE x.correction_key=c.correction_key),false)
 WHEN c.historical_subscription_id IS NULL AND c.historical_order_id IS NULL AND c.current_payment_id IS NULL AND c.current_order_id IS NULL AND c.receipt_lineage_hash IS NULL
 THEN private.club_paid_lesson_claim_valid_legacy(c) ELSE private.club_paid_receipt_valid(c) END
$$;

CREATE FUNCTION public.preview_club_paid_credit_transfer(k uuid,s uuid,pay uuid,cap timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.club_paid_lesson_corrections; x private.club_paid_credit_transfers; BEGIN
 SELECT * INTO c FROM private.club_paid_lesson_corrections WHERE correction_key=k;
 IF NOT FOUND THEN RAISE EXCEPTION 'credit_transfer_correction_missing'; END IF;
 x.correction_key:=k;x.current_subscription_id:=s;x.current_payment_id:=pay;x.valid_until:=cap;
 x.original_claim:=to_jsonb(c);x.historical_snapshot:=private.club_credit_history(c);
 RETURN jsonb_build_object('eligible',private.club_credit_transfer_valid(c,x),'fingerprint',md5(jsonb_build_array(x.original_claim,x.historical_snapshot,private.club_credit_current(s,pay))::text),'valid_until',cap,'application_snapshot',private.club_credit_current(s,pay));
END $$;
CREATE FUNCTION public.record_club_paid_credit_transfer(k uuid,s uuid,pay uuid,cap timestamptz,expected_hash text,evidence text,operator_ref text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.club_paid_lesson_corrections; x private.club_paid_credit_transfers; prior private.club_paid_credit_transfers; preview jsonb; BEGIN
 IF k IS NULL OR s IS NULL OR pay IS NULL OR cap IS NULL OR cap<=now() OR expected_hash IS NULL OR expected_hash !~ '^[0-9a-f]{32}$' OR evidence IS NULL OR length(evidence) NOT BETWEEN 16 AND 256 OR operator_ref IS NULL OR length(operator_ref) NOT BETWEEN 1 AND 96 THEN RAISE EXCEPTION 'invalid_credit_transfer_input'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(k::text,0));
 SELECT * INTO prior FROM private.club_paid_credit_transfers WHERE correction_key=k;
 IF FOUND THEN
 IF (prior.current_subscription_id,prior.current_payment_id,prior.valid_until,prior.source_fingerprint,prior.evidence_ref,prior.operator_ref) IS DISTINCT FROM(s,pay,cap,expected_hash,evidence,operator_ref) THEN RAISE EXCEPTION 'credit_transfer_idempotency_conflict'; END IF;
 RETURN jsonb_build_object('created',false,'active',(SELECT private.club_credit_transfer_valid(c0,prior) FROM private.club_paid_lesson_corrections c0 WHERE c0.correction_key=k));
 END IF;
 SELECT * INTO c FROM private.club_paid_lesson_corrections WHERE correction_key=k FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'credit_transfer_correction_missing'; END IF;
 PERFORM 1 FROM private.club_paid_lesson_correction_audit WHERE correction_key=k FOR SHARE;
 PERFORM 1 FROM public.subscriptions_v2 WHERE id IN(s,c.source_subscription_id) ORDER BY id FOR SHARE;
 PERFORM 1 FROM public.payments_v2 WHERE id IN(pay,c.source_payment_id) OR id IN(SELECT id FROM private.club_credit_reversals(pay,s) UNION SELECT id FROM private.club_credit_reversals(c.source_payment_id,c.source_subscription_id)) ORDER BY id FOR SHARE;
 PERFORM 1 FROM public.orders_v2 WHERE id IN(SELECT order_id FROM public.subscriptions_v2 WHERE id=s) FOR SHARE;
 PERFORM 1 FROM public.profiles WHERE id=c.profile_id FOR SHARE;
 PERFORM 1 FROM public.training_lessons WHERE id=c.lesson_id FOR SHARE;
 PERFORM 1 FROM public.access_rules WHERE id=c.rule_id FOR SHARE;
 preview:=public.preview_club_paid_credit_transfer(k,s,pay,cap);
 IF preview->>'fingerprint' IS DISTINCT FROM expected_hash THEN RAISE EXCEPTION 'credit_transfer_source_drift'; END IF;
 IF preview->>'eligible' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'credit_transfer_evidence_mismatch'; END IF;
 x.correction_key:=k;x.current_subscription_id:=s;x.current_payment_id:=pay;x.valid_until:=cap;
 x.original_claim:=to_jsonb(c);x.historical_snapshot:=private.club_credit_history(c);
 x.application_snapshot:=preview->'application_snapshot';x.source_fingerprint:=expected_hash;
 x.evidence_ref:=evidence;x.operator_ref:=operator_ref;x.recorded_at:=statement_timestamp();
 INSERT INTO private.club_paid_credit_transfers SELECT(x).*;
 RETURN jsonb_build_object('created',true,'active',private.club_credit_transfer_valid(c,x));
END $$;
DO $acl$ DECLARE f record; BEGIN
 FOR f IN SELECT p.oid::regprocedure signature,n.nspname='public' AS writer FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE (n.nspname='private' AND p.proname IN('club_credit_reversals','club_credit_history','club_credit_current','club_credit_transfer_valid','club_paid_lesson_claim_valid')) OR (n.nspname='public' AND p.proname IN('preview_club_paid_credit_transfer','record_club_paid_credit_transfer')) LOOP
 EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f.signature);
 IF f.writer THEN
 EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',f.signature);
 END IF;
 END LOOP;
END $acl$;
DO $postcheck$ BEGIN
 IF EXISTS(SELECT 1 FROM private.club_paid_credit_transfers)
 OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='private.club_paid_lesson_claim_valid_legacy(private.club_paid_lesson_corrections)'::regprocedure) IS DISTINCT FROM 'c930d75b027f5c2b74f16aa021bce680'
 OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='private.club_paid_receipt_valid(private.club_paid_lesson_corrections)'::regprocedure) IS DISTINCT FROM '056c6cac4337ee3c5fedb40dd3909f81'
 OR has_function_privilege('authenticated','public.record_club_paid_credit_transfer(uuid,uuid,uuid,timestamptz,text,text,text)','EXECUTE')
 OR has_function_privilege('anon','public.preview_club_paid_credit_transfer(uuid,uuid,uuid,timestamptz)','EXECUTE')
 THEN RAISE EXCEPTION 'credit_transfer_postcondition_failed'; END IF;
END $postcheck$;
