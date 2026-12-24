-- An irrevocable, explicit concession. It is not a payment and never changes paid_amount.
CREATE TABLE public.installment_rounding_adjustments (
 order_id uuid PRIMARY KEY REFERENCES public.orders_v2(id),
 link_id uuid NOT NULL REFERENCES public.payment_links(id), minor integer NOT NULL CHECK(minor=1),
 actor_id uuid NOT NULL, reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000), created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.installment_rounding_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.installment_rounding_adjustments FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON public.installment_rounding_adjustments TO service_role;
CREATE POLICY installment_rounding_service ON public.installment_rounding_adjustments FOR ALL TO service_role USING(true) WITH CHECK(true);
CREATE TABLE public.installment_replacement_links (
 link_id uuid PRIMARY KEY REFERENCES public.payment_links(id),order_id uuid NOT NULL REFERENCES public.orders_v2(id),subscription_v2_id uuid NOT NULL REFERENCES public.subscriptions_v2(id),
 request_id uuid NOT NULL UNIQUE,state text NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','cancel_pending','checkout_pending','unknown')),remaining_minor bigint NOT NULL CHECK(remaining_minor>0),schedule_minor jsonb NOT NULL,interval_days int NOT NULL CHECK(interval_days BETWEEN 1 AND 366),provider_subscription_id text,checkout_attempt_id uuid,checkout_url text,checkout_created_at timestamptz,
 provider_dispatched_at timestamptz, recovery_version integer NOT NULL DEFAULT 0,last_failure_uid text,last_failure_at timestamptz,failure_previous_status text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION public.installment_rounding_immutable_v1() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$ BEGIN RAISE EXCEPTION 'installment_rounding_immutable'; END $$;
REVOKE ALL ON FUNCTION public.installment_rounding_immutable_v1() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER installment_rounding_immutable BEFORE UPDATE OR DELETE ON public.installment_rounding_adjustments FOR EACH ROW EXECUTE FUNCTION public.installment_rounding_immutable_v1();
REVOKE UPDATE,DELETE,TRUNCATE ON public.installment_rounding_adjustments FROM service_role;
ALTER TABLE public.installment_replacement_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.installment_replacement_links FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.installment_replacement_links TO service_role;
CREATE POLICY installment_replacement_service ON public.installment_replacement_links FOR ALL TO service_role USING(true) WITH CHECK(true);
CREATE TABLE public.installment_checkout_recovery_cases (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), link_id uuid NOT NULL REFERENCES public.payment_links(id),order_id uuid NOT NULL REFERENCES public.orders_v2(id),
 checkout_attempt_id uuid, recovery_version integer NOT NULL CHECK(recovery_version>=0), expected_provider_id text, proof_kind text NOT NULL CHECK(proof_kind IN ('not_dispatched','bank_terminal','bank_document')),
 evidence_reference text NOT NULL, first_actor uuid NOT NULL, second_actor uuid, approved boolean NOT NULL DEFAULT false, consumed boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),CHECK(second_actor IS NULL OR second_actor<>first_actor),CHECK(proof_kind<>'bank_document' OR NOT approved OR second_actor IS NOT NULL)
);
CREATE UNIQUE INDEX installment_recovery_attempt ON public.installment_checkout_recovery_cases(link_id,recovery_version,coalesce(checkout_attempt_id,'00000000-0000-0000-0000-000000000000'::uuid));
ALTER TABLE public.installment_checkout_recovery_cases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.installment_checkout_recovery_cases FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.installment_checkout_recovery_cases TO service_role;
CREATE POLICY installment_recovery_service ON public.installment_checkout_recovery_cases FOR ALL TO service_role USING(true) WITH CHECK(true);
CREATE FUNCTION public.installment_replacement_binding_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE resetting boolean;
BEGIN
 resetting:=NEW.recovery_version=OLD.recovery_version+1 AND NEW.state='ready'
   AND NEW.checkout_attempt_id IS NULL AND NEW.provider_subscription_id IS NULL AND NEW.checkout_url IS NULL AND NEW.checkout_created_at IS NULL AND NEW.provider_dispatched_at IS NULL
   AND EXISTS(SELECT 1 FROM public.installment_checkout_recovery_cases c WHERE c.link_id=OLD.link_id AND c.order_id=OLD.order_id AND c.recovery_version=OLD.recovery_version AND c.checkout_attempt_id IS NOT DISTINCT FROM OLD.checkout_attempt_id AND c.expected_provider_id IS NOT DISTINCT FROM OLD.provider_subscription_id AND c.approved AND NOT c.consumed);
 IF (NEW.recovery_version IS DISTINCT FROM OLD.recovery_version AND NOT resetting)
 OR (OLD.provider_dispatched_at IS NOT NULL AND NEW.provider_dispatched_at IS DISTINCT FROM OLD.provider_dispatched_at AND NOT resetting) THEN RAISE EXCEPTION 'replacement_binding_immutable'; END IF;
 IF NEW.subscription_v2_id IS DISTINCT FROM OLD.subscription_v2_id OR NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.request_id IS DISTINCT FROM OLD.request_id OR NEW.remaining_minor IS DISTINCT FROM OLD.remaining_minor OR NEW.schedule_minor IS DISTINCT FROM OLD.schedule_minor OR NEW.interval_days IS DISTINCT FROM OLD.interval_days
 OR (OLD.provider_subscription_id IS NOT NULL AND NEW.provider_subscription_id IS DISTINCT FROM OLD.provider_subscription_id AND NOT resetting)
 OR (OLD.checkout_attempt_id IS NOT NULL AND NEW.checkout_attempt_id IS DISTINCT FROM OLD.checkout_attempt_id AND NOT resetting)
 OR (OLD.checkout_url IS NOT NULL AND NEW.checkout_url IS DISTINCT FROM OLD.checkout_url AND NOT resetting)
 OR (OLD.checkout_created_at IS NOT NULL AND NEW.checkout_created_at IS DISTINCT FROM OLD.checkout_created_at AND NOT resetting) THEN RAISE EXCEPTION 'replacement_binding_immutable'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.installment_replacement_binding_v1() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER installment_replacement_binding BEFORE UPDATE ON public.installment_replacement_links FOR EACH ROW EXECUTE FUNCTION public.installment_replacement_binding_v1();

-- Match the existing read projection: only explicit, verified bePaid rebill descendants count.
CREATE FUNCTION public.installment_replacement_family_v1(p_root uuid) RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='15s' AS $$
DECLARE root public.orders_v2%ROWTYPE; family uuid[];
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 SELECT * INTO root FROM public.orders_v2 WHERE id=p_root;
 IF NOT FOUND THEN RAISE EXCEPTION 'installment_family_root_missing'; END IF;
 WITH RECURSIVE tree(id) AS (SELECT p_root UNION SELECT o.id FROM public.orders_v2 o JOIN tree t ON o.meta->>'parent_order_id'=t.id::text)
 SELECT array_agg(id ORDER BY id) INTO family FROM tree;
 IF cardinality(family)>1000 THEN RAISE EXCEPTION 'installment_family_too_large'; END IF;
 PERFORM id FROM public.orders_v2 WHERE id=ANY(family) ORDER BY id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM public.orders_v2 c WHERE c.id=ANY(family) AND c.id<>p_root AND (
 c.user_id IS DISTINCT FROM root.user_id OR c.product_id IS DISTINCT FROM root.product_id OR c.tariff_id IS DISTINCT FROM root.tariff_id OR c.currency IS DISTINCT FROM root.currency OR coalesce(c.is_deleted,false)
 OR coalesce(c.meta->>'manual_review','false')<>'false' OR coalesce(c.meta->>'refund_candidate','false')<>'false' OR coalesce(c.meta->>'do_not_grant_access','false')<>'false'
 OR c.meta->>'source' IS DISTINCT FROM 'bepaid_rebill' OR c.meta->>'payment_flow' IS DISTINCT FROM 'bepaid_subscription_charge'
 OR root.bepaid_subscription_id IS NULL OR c.bepaid_subscription_id IS DISTINCT FROM root.bepaid_subscription_id
 OR NOT EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.order_id=c.id AND p.provider='bepaid' AND p.provider_payment_id=c.meta->>'materialized_from_payment_uid' AND p.status::text IN ('succeeded','refunded','partially_refunded') AND NOT coalesce(p.is_deleted,false))))
 OR EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.order_id=ANY(family) AND (p.user_id IS DISTINCT FROM root.user_id OR p.currency IS DISTINCT FROM root.currency)) THEN RAISE EXCEPTION 'installment_family_identity_mismatch'; END IF;
 RETURN family;
END $$;
REVOKE ALL ON FUNCTION public.installment_replacement_family_v1(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.installment_replacement_family_v1(uuid) TO service_role;

-- NOT FOR PRODUCTION without separate approval. Atomic local replacement; live provider cancellation gates checkout activation.
CREATE OR REPLACE FUNCTION public.create_existing_installment_payment_link_v1(
  p_actor_id uuid, p_order_id uuid, p_sub_id uuid,
  p_order_updated_at timestamptz, p_sub_updated_at timestamptz,
  p_expected_payments jsonb, p_expected_providers jsonb,
  p_quote jsonb, p_token text, p_request_id uuid, p_reason text, p_replace_confirmed boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
SET lock_timeout = '3s' SET statement_timeout = '15s'
AS $$
DECLARE
  v_order public.orders_v2%ROWTYPE;
  v_sub public.subscriptions_v2%ROWTYPE;
  v_existing public.payment_links%ROWTYPE;
  v_link public.payment_links%ROWTYPE;
  v_family uuid[];
  v_total numeric;
  v_paid numeric;
  v_count integer;
  v_schedule_total bigint;
  v_first bigint;
  v_rounding int;
  v_previous_rounding int;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'repayment_service_only'; END IF;
  IF p_actor_id IS NULL OR public.has_admin_section_access(p_actor_id, 'payments', 'edit') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'repayment_forbidden';
  END IF;
  SELECT * INTO v_order FROM public.orders_v2 WHERE id=p_order_id FOR UPDATE;
  SELECT * INTO v_sub FROM public.subscriptions_v2 WHERE id=p_sub_id FOR UPDATE;
  IF v_order.id IS NULL OR v_sub.id IS NULL OR v_sub.order_id IS DISTINCT FROM v_order.id
    OR v_sub.user_id IS DISTINCT FROM v_order.user_id OR v_sub.product_id IS DISTINCT FROM v_order.product_id
    OR v_sub.tariff_id IS DISTINCT FROM v_order.tariff_id OR v_order.user_id IS NULL
    OR v_order.status::text NOT IN ('paid','partial') OR v_order.currency <> 'BYN'
    OR (NOT EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=p_order_id) AND (coalesce(v_order.meta->'installment'->>'model','') NOT IN ('bepaid_finite_subscription','historical_manual_installment') OR v_order.meta->'installment'->>'original_order_id' IS DISTINCT FROM p_order_id::text)) THEN
    RAISE EXCEPTION 'repayment_identity_mismatch';
  END IF;
  v_family:=public.installment_replacement_family_v1(p_order_id);
  IF coalesce(v_sub.auto_renew,false) THEN RAISE EXCEPTION 'repayment_auto_renew_requires_review'; END IF;
  -- Retry the same create request without generating a second customer link.
  SELECT * INTO v_existing FROM public.payment_links
    WHERE meta->'repayment'->>'request_id'=p_request_id::text
      AND meta->'repayment'->>'original_order_id'=p_order_id::text LIMIT 1;
  IF v_existing.id IS NOT NULL THEN
    IF v_existing.created_by IS DISTINCT FROM p_actor_id
      OR v_existing.meta->'repayment'->>'fingerprint' IS DISTINCT FROM p_quote->>'fingerprint'
      OR v_existing.meta->'repayment'->'schedule_minor' IS DISTINCT FROM p_quote->'schedule_minor'
      OR v_existing.meta->'repayment'->>'payment_type' IS DISTINCT FROM p_quote->>'payment_type'
      OR v_existing.meta->'repayment'->>'interval_days' IS DISTINCT FROM p_quote->>'interval_days' THEN
      RAISE EXCEPTION 'repayment_request_conflict';
    END IF;
    RETURN jsonb_build_object('payment_link_id',v_existing.id,'public_url',v_existing.public_url,'reused',true);
  END IF;
  PERFORM id FROM public.installment_payments WHERE order_id=p_order_id ORDER BY id FOR UPDATE;
  IF (SELECT count(*) FROM public.installment_payments WHERE order_id=p_order_id)<>jsonb_array_length(coalesce(p_quote->'expected_schedule','[]')) OR EXISTS(
    SELECT 1 FROM jsonb_to_recordset(coalesce(p_quote->'expected_schedule','[]')) x(id uuid,status text,amount numeric,updated_at timestamptz)
    LEFT JOIN public.installment_payments i ON i.id=x.id AND i.order_id=p_order_id AND i.status::text=x.status AND i.amount=x.amount AND i.updated_at=x.updated_at WHERE i.id IS NULL
  ) THEN RAISE EXCEPTION 'repayment_schedule_changed'; END IF;
  IF p_replace_confirmed IS DISTINCT FROM true THEN RAISE EXCEPTION 'repayment_schedule_confirmation_required'; END IF;
  IF EXISTS(SELECT 1 FROM public.zg27_charge_claims WHERE order_id=p_order_id AND state IN ('reserved','dispatched','unknown'))
    OR EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=p_order_id AND status::text='processing')
    OR EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=ANY(v_family) AND NOT coalesce(is_deleted,false) AND status::text IN ('pending','processing')) THEN
    RAISE EXCEPTION 'repayment_uncertain_charge_hold'; END IF;
  IF v_order.updated_at IS DISTINCT FROM p_order_updated_at OR v_sub.updated_at IS DISTINCT FROM p_sub_updated_at THEN
    RAISE EXCEPTION 'repayment_quote_changed';
  END IF;
  PERFORM id FROM public.provider_subscriptions WHERE subscription_v2_id=p_sub_id ORDER BY id FOR UPDATE;
  SELECT count(*) INTO v_count FROM public.provider_subscriptions WHERE subscription_v2_id=p_sub_id;
  IF v_count <> jsonb_array_length(p_expected_providers) OR EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_expected_providers) AS x(id uuid,updated_at timestamptz)
      LEFT JOIN public.provider_subscriptions p ON p.id=x.id AND p.subscription_v2_id=p_sub_id AND p.updated_at=x.updated_at
      WHERE p.id IS NULL
  ) THEN RAISE EXCEPTION 'repayment_quote_changed'; END IF;
  IF EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE subscription_v2_id=p_sub_id AND state NOT IN ('canceled','cancelled','failed','expired','completed','terminated')) THEN RAISE EXCEPTION 'repayment_live_mandate_requires_reconciliation'; END IF;
  PERFORM id FROM public.payments_v2 WHERE order_id=ANY(v_family) ORDER BY id FOR SHARE;
  SELECT count(*) INTO v_count FROM public.payments_v2 WHERE order_id=ANY(v_family);
  IF v_count <> jsonb_array_length(p_expected_payments) OR EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_expected_payments) AS x(id uuid,updated_at timestamptz)
      LEFT JOIN public.payments_v2 p ON p.id=x.id AND p.order_id=ANY(v_family) AND p.updated_at=x.updated_at
      WHERE p.id IS NULL
  ) THEN RAISE EXCEPTION 'repayment_quote_changed'; END IF;
  IF EXISTS (SELECT 1 FROM public.payments_v2 WHERE order_id=ANY(v_family) AND NOT is_deleted
    AND (coalesce(refunded_amount,0)>0 OR status::text IN ('refunded','partially_refunded'))) THEN
    RAISE EXCEPTION 'repayment_refund_requires_review';
  END IF;
  SELECT coalesce(sum(amount),0) INTO v_paid FROM (
    SELECT DISTINCT ON (provider,coalesce(provider_payment_id,id::text)) amount
    FROM public.payments_v2 WHERE order_id=ANY(v_family) AND NOT is_deleted AND status::text='succeeded'
    ORDER BY provider,coalesce(provider_payment_id,id::text),id
  ) paid;
  SELECT coalesce(sum(minor),0) INTO v_previous_rounding FROM public.installment_rounding_adjustments WHERE order_id=p_order_id;
  v_total := coalesce((v_order.meta->'installment'->>'effective_total_byn')::numeric,v_order.final_price)-v_previous_rounding/100.0;
  v_rounding := coalesce((p_quote->>'rounding_minor')::int,0);
  IF v_rounding NOT IN (0,1) OR (v_rounding=1 AND (
    v_previous_rounding<>0 OR p_quote->>'rounding_writeoff_confirmed' IS DISTINCT FROM 'true' OR p_replace_confirmed IS DISTINCT FROM true
    OR v_order.product_id IS DISTINCT FROM 'e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid OR NOT coalesce(v_order.meta ? 'zg27_installment',false)
    OR p_quote->>'payment_type' IS DISTINCT FROM 'subscription')) THEN RAISE EXCEPTION 'repayment_rounding_not_allowed'; END IF;
  IF v_total*100<>trunc(v_total*100) OR v_paid*100<>trunc(v_paid*100) THEN RAISE EXCEPTION 'repayment_invalid_money'; END IF;
  SELECT sum(value::bigint), count(*) INTO v_schedule_total,v_count FROM jsonb_array_elements_text(p_quote->'schedule_minor');
  v_first := (p_quote->'schedule_minor'->>0)::bigint;
  IF EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=p_order_id AND status::text IN ('pending','failed')) AND
   (SELECT sum(round(amount*100)) FROM public.installment_payments WHERE order_id=p_order_id AND status::text IN ('pending','failed')) IS DISTINCT FROM v_schedule_total+v_rounding THEN RAISE EXCEPTION 'repayment_schedule_balance_mismatch'; END IF;
  IF v_paid<=0 OR v_paid>=v_total OR v_count NOT BETWEEN 1 AND 60 OR v_first<100
    OR v_schedule_total+v_rounding IS DISTINCT FROM ((v_total-v_paid)*100)::bigint
    OR (p_quote->>'paid_minor')::bigint IS DISTINCT FROM (v_paid*100)::bigint
    OR p_quote->>'original_order_id' IS DISTINCT FROM p_order_id::text
    OR p_quote->>'subscription_v2_id' IS DISTINCT FROM p_sub_id::text
    OR p_quote->>'payment_type' NOT IN ('one_time','subscription')
    OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_quote->'schedule_minor') n WHERE n.value::bigint<100) THEN
    RAISE EXCEPTION 'repayment_invalid_quote';
  END IF;
  IF v_count>coalesce((SELECT count(*)::int FROM public.installment_payments WHERE order_id=p_order_id AND status::text IN ('pending','failed') HAVING count(*)>0),greatest(1,coalesce(nullif((SELECT count(*)::int FROM public.installment_payments WHERE order_id=p_order_id),0),(v_order.meta->'installment'->>'billing_cycles')::int)-(SELECT count(*)::int FROM public.payments_v2 WHERE order_id=ANY(v_family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false)))) THEN RAISE EXCEPTION 'repayment_schedule_cannot_grow'; END IF;
  IF v_rounding=1 AND (v_count<2 OR ((v_total-v_paid)*100)::bigint % v_count<>1) THEN RAISE EXCEPTION 'repayment_rounding_not_allowed'; END IF;
  IF p_quote->>'payment_type'='subscription' AND (
    v_count<2 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(p_quote->'schedule_minor') n
      WHERE n.value::bigint IS DISTINCT FROM v_first
    )
  ) THEN
    RAISE EXCEPTION 'repayment_autopay_requires_equal_payments';
  END IF;
  IF EXISTS (SELECT 1 FROM public.provider_subscriptions WHERE subscription_v2_id=p_sub_id
    AND state NOT IN ('canceled','cancelled','failed','expired','completed','terminated'))
    AND p_replace_confirmed IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'repayment_mandate_confirmation_required';
  END IF;
  IF EXISTS(SELECT 1 FROM public.installment_replacement_links WHERE order_id=p_order_id AND (state IN ('unknown','cancel_pending','checkout_pending') OR checkout_attempt_id IS NOT NULL)) THEN RAISE EXCEPTION 'repayment_uncertain_replacement_hold'; END IF;
  IF p_quote->>'payment_type'='one_time' AND v_count<>1 THEN RAISE EXCEPTION 'repayment_invalid_quote'; END IF;
  IF EXISTS (SELECT 1 FROM public.payment_links WHERE meta->'repayment'->>'original_order_id'=p_order_id::text
    AND status='active' AND (expires_at IS NULL OR expires_at>now())) THEN
    RAISE EXCEPTION 'repayment_active_link_exists';
  END IF;
  IF length(p_reason) NOT BETWEEN 1 AND 1000 OR p_token !~ '^[a-f0-9]{48}$' THEN RAISE EXCEPTION 'repayment_invalid_request'; END IF;
  INSERT INTO public.payment_links (user_id,product_id,tariff_id,amount,currency,payment_type,provider,provider_mode,
    status,url_token,public_url,max_uses,expires_at,created_by,responsible_user_id,description,meta)
  VALUES (v_order.user_id,v_order.product_id,v_order.tariff_id,v_first,'BYN',p_quote->>'payment_type','bepaid','fixed',
    'active',p_token,'https://gorbova.by/pay/'||p_token,1,now()+interval '7 days',p_actor_id,v_order.responsible_user_id,
    'Доплата по существующей рассрочке',jsonb_build_object('allowed_payment_providers',jsonb_build_array('bepaid'),
      'repayment',p_quote||jsonb_build_object('request_id',p_request_id,'reason',p_reason,'replace_mandate_confirmed',p_replace_confirmed,'checkout_state',CASE WHEN EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE subscription_v2_id=p_sub_id AND state NOT IN ('canceled','cancelled','failed','expired','completed','terminated')) THEN 'cancel_pending' ELSE 'draft' END)))
  RETURNING * INTO v_link;
  INSERT INTO public.installment_replacement_links(link_id,order_id,subscription_v2_id,request_id,remaining_minor,schedule_minor,interval_days,state)
  VALUES(v_link.id,p_order_id,p_sub_id,p_request_id,v_schedule_total,p_quote->'schedule_minor',coalesce((p_quote->>'interval_days')::int,30),CASE WHEN v_link.meta->'repayment'->>'checkout_state'='cancel_pending' THEN 'cancel_pending' ELSE 'ready' END);
  IF v_rounding=1 THEN
    INSERT INTO public.installment_rounding_adjustments(order_id,link_id,minor,actor_id,reason) VALUES(p_order_id,v_link.id,1,p_actor_id,p_reason);
    UPDATE public.orders_v2 SET meta=coalesce(meta,'{}')||jsonb_build_object('installment_rounding_writeoff_minor',1) WHERE id=p_order_id;
    INSERT INTO public.audit_logs(actor_type,actor_user_id,action,target_user_id,meta) VALUES('user',p_actor_id,'installment.rounding_written_off',v_order.user_id,
      jsonb_build_object('order_id',p_order_id,'link_id',v_link.id,'minor',1,'reason',p_reason,'confirmed',true,'actual_payments_changed',false));
  END IF;
  UPDATE public.subscriptions_v2 SET next_charge_at=NULL WHERE id=p_sub_id;
  UPDATE public.installment_payments SET status='cancelled',error_message='replaced_by_payment_link:'||v_link.id::text||':'||left(p_reason,200)
    WHERE order_id=p_order_id AND status::text IN ('pending','failed');
  INSERT INTO public.audit_logs(actor_type,actor_user_id,action,target_user_id,meta)
  VALUES ('user',p_actor_id,'installment.repayment_link_created',v_order.user_id,jsonb_build_object(
    'order_id',p_order_id,'subscription_v2_id',p_sub_id,'payment_link_id',v_link.id,'request_id',p_request_id,
    'paid_minor',(v_paid*100)::bigint,'remaining_minor',v_schedule_total,'schedule_minor',p_quote->'schedule_minor',
    'reason',p_reason,'closed_schedule',true,'card_token_revoked',false,'cancelled_ids',(SELECT jsonb_agg(id) FROM public.installment_payments WHERE order_id=p_order_id AND error_message LIKE 'replaced_by_payment_link:'||v_link.id::text||':%'),'new_orders',0,'new_subscriptions',0,'provider_calls',0));
  RETURN jsonb_build_object('payment_link_id',v_link.id,'public_url',v_link.public_url,'reused',false);
END $$;
REVOKE ALL ON FUNCTION public.create_existing_installment_payment_link_v1(uuid,uuid,uuid,timestamptz,timestamptz,jsonb,jsonb,jsonb,text,uuid,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_existing_installment_payment_link_v1(uuid,uuid,uuid,timestamptz,timestamptz,jsonb,jsonb,jsonb,text,uuid,text,boolean) TO service_role;

CREATE FUNCTION public.record_installment_replacement_receipt_v1(p_link uuid,p_uid text,p_amount bigint,p_currency text,p_paid_at timestamptz,p_provider_subscription text DEFAULT NULL,p_next_charge_at timestamptz DEFAULT NULL,p_attempt uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' AS $$
DECLARE family uuid[]; own public.installment_replacement_links%ROWTYPE; o public.orders_v2%ROWTYPE; l public.payment_links%ROWTYPE; prior public.payments_v2%ROWTYPE; paid numeric; pid uuid; restore_status public.subscriptions_v2.status%TYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link;
 IF NOT FOUND THEN RAISE EXCEPTION 'replacement_ownership_unproven'; END IF;
 SELECT * INTO o FROM public.orders_v2 WHERE id=own.order_id FOR UPDATE;
 family:=public.installment_replacement_family_v1(own.order_id);
 SELECT * INTO l FROM public.payment_links WHERE id=p_link FOR UPDATE;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link FOR UPDATE;
 IF l.user_id IS DISTINCT FROM o.user_id OR l.product_id IS DISTINCT FROM o.product_id OR l.tariff_id IS DISTINCT FROM o.tariff_id
 OR l.meta->'repayment'->>'subscription_v2_id' IS DISTINCT FROM own.subscription_v2_id::text
 OR NOT EXISTS(SELECT 1 FROM public.subscriptions_v2 WHERE id=own.subscription_v2_id AND order_id=o.id AND user_id=o.user_id AND product_id=o.product_id AND tariff_id=o.tariff_id) THEN RAISE EXCEPTION 'replacement_receipt_identity'; END IF;
 IF p_attempt IS DISTINCT FROM own.checkout_attempt_id THEN RAISE EXCEPTION 'replacement_attempt_mismatch'; END IF;
 IF own.state<>'ready' THEN
   IF own.state NOT IN ('checkout_pending','unknown') OR p_attempt IS NULL OR own.provider_dispatched_at IS NULL
    OR p_currency IS DISTINCT FROM 'BYN' OR p_amount IS DISTINCT FROM (own.schedule_minor->>0)::bigint OR p_paid_at IS NULL OR coalesce(p_uid,'')='' THEN RAISE EXCEPTION 'replacement_ownership_unproven'; END IF;
   IF jsonb_array_length(own.schedule_minor)>1 THEN
     IF coalesce(p_provider_subscription,'')='' OR (own.provider_subscription_id IS NOT NULL AND own.provider_subscription_id IS DISTINCT FROM p_provider_subscription) THEN RAISE EXCEPTION 'replacement_receipt_amount'; END IF;
     PERFORM pg_advisory_xact_lock(hashtextextended('replacement-provider:'||p_provider_subscription,0));
     INSERT INTO public.provider_subscriptions(provider,provider_subscription_id,subscription_v2_id,order_id,user_id,profile_id,state,amount_cents,currency,interval_days,meta)
     SELECT 'bepaid',p_provider_subscription,own.subscription_v2_id,o.id,o.user_id,o.profile_id,'active',(own.schedule_minor->>0)::bigint,'BYN',own.interval_days,
       jsonb_build_object('tracking_id','repayment:'||p_link::text||':order:'||o.id::text||':attempt:'||p_attempt::text,'payment_method','internal_installment','repayment',jsonb_build_object('contract_version',1,'payment_link_id',p_link,'original_order_id',o.id,'schedule_minor',own.schedule_minor,'changes_access',false))
     WHERE NOT EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider_subscription) ON CONFLICT DO NOTHING;
     IF (SELECT count(*) FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider_subscription)<>1
       OR NOT EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider_subscription AND order_id=o.id AND user_id=o.user_id AND subscription_v2_id=own.subscription_v2_id) THEN RAISE EXCEPTION 'replacement_provider_identity'; END IF;
   END IF;
   UPDATE public.installment_replacement_links SET state='ready',provider_subscription_id=CASE WHEN jsonb_array_length(schedule_minor)>1 THEN p_provider_subscription ELSE provider_subscription_id END WHERE link_id=p_link RETURNING * INTO own;
   INSERT INTO public.audit_logs(actor_type,action,target_user_id,meta) VALUES('system','installment.recovery_positive_receipt',o.user_id,jsonb_build_object('order_id',o.id,'link_id',p_link,'checkout_attempt_id',p_attempt,'changes_access',false));
 END IF;
 IF l.user_id IS DISTINCT FROM o.user_id OR coalesce(o.is_deleted,false) OR o.status::text IN ('canceled','refunded')
 OR p_currency IS DISTINCT FROM 'BYN' OR p_amount IS NULL OR p_amount<=0 OR p_paid_at IS NULL OR coalesce(p_uid,'')='' THEN RAISE EXCEPTION 'replacement_receipt_identity'; END IF;
 IF (jsonb_array_length(own.schedule_minor)>1 AND (p_provider_subscription IS NULL OR own.provider_subscription_id IS NULL OR own.provider_subscription_id IS DISTINCT FROM p_provider_subscription))
 OR p_amount IS DISTINCT FROM (own.schedule_minor->>0)::bigint THEN RAISE EXCEPTION 'replacement_receipt_amount'; END IF;
 IF jsonb_array_length(own.schedule_minor)=1 OR p_next_charge_at<=p_paid_at OR p_next_charge_at>p_paid_at+make_interval(days=>own.interval_days*2) THEN p_next_charge_at:=NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('replacement-receipt:'||p_uid,0));
 SELECT * INTO prior FROM public.payments_v2 WHERE provider='bepaid' AND provider_payment_id=p_uid LIMIT 1 FOR UPDATE;
 IF FOUND THEN
 IF prior.order_id IS DISTINCT FROM o.id OR prior.user_id IS DISTINCT FROM o.user_id OR prior.status::text<>'succeeded' OR prior.amount*100<>p_amount OR prior.meta->>'payment_link_id' IS DISTINCT FROM p_link::text THEN RAISE EXCEPTION 'replacement_uid_conflict'; END IF;
 UPDATE public.payment_reconcile_queue SET status='materialized',processed_order_id=o.id,processed_at=now(),last_error=NULL WHERE bepaid_uid=p_uid AND status IN ('pending','error');
 RETURN jsonb_build_object('success',true,'payment_id',prior.id,'reused',true); END IF;
 IF EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=ANY(family) AND NOT coalesce(is_deleted,false) AND (coalesce(refunded_amount,0)>0 OR status::text IN ('pending','processing','refunded','partially_refunded'))) THEN RAISE EXCEPTION 'replacement_money_hold'; END IF;
 SELECT coalesce(sum(amount),0) INTO paid FROM (SELECT DISTINCT ON(provider,coalesce(provider_payment_id,id::text)) amount FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false) ORDER BY provider,coalesce(provider_payment_id,id::text),id) x;
 IF round(((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0)-paid)*100)<p_amount THEN RAISE EXCEPTION 'replacement_above_remaining'; END IF;
 INSERT INTO public.payments_v2(order_id,user_id,profile_id,amount,currency,status,provider,provider_payment_id,paid_at,origin,transaction_type,is_recurring,meta)
 VALUES(o.id,o.user_id,o.profile_id,p_amount/100.0,'BYN','succeeded','bepaid',p_uid,p_paid_at,'bepaid','payment',jsonb_array_length(own.schedule_minor)>1,jsonb_build_object('payment_link_id',p_link,'replacement_receipt',true,'changes_access',false)) RETURNING id INTO pid;
 UPDATE public.orders_v2 SET paid_amount=paid+p_amount/100.0,meta=jsonb_set(coalesce(meta,'{}'),'{installment_progress}',coalesce(meta->'installment_progress','{}')||jsonb_build_object(
 'source','repayment_factual_ledger','model',coalesce(o.meta->'installment'->>'model','schedule_backed_installment_v1'),
 'paid_total_byn',paid+p_amount/100.0,'remaining_total_byn',(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0)-paid-p_amount/100.0,
 'per_payment_byn',(own.schedule_minor->>0)::numeric/100,'paid_billing_cycles',(SELECT count(DISTINCT (provider,coalesce(provider_payment_id,id::text))) FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false)),
 'billing_cycles',(SELECT count(DISTINCT (provider,coalesce(provider_payment_id,id::text))) FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false))+round((((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0)-paid)*100-p_amount)/(own.schedule_minor->>0)::numeric),
 'next_charge_at',p_next_charge_at,'last_provider_payment_uid',p_uid)) WHERE id=o.id;
 IF paid+p_amount/100.0=(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0) THEN UPDATE public.orders_v2 SET status='paid' WHERE id=o.id;
 UPDATE public.subscriptions_v2 SET meta=jsonb_set(meta,ARRAY['zg27_installment_orders',o.id::text,'completed'],'true'::jsonb,true) WHERE order_id=o.id AND meta->'zg27_installment_orders'->o.id::text IS NOT NULL; ELSE UPDATE public.orders_v2 SET status='partial' WHERE id=o.id; END IF;
 UPDATE public.provider_subscriptions SET last_error=NULL,meta=coalesce(meta,'{}')||jsonb_build_object('last_charge_attempt_success',true,'last_charge_attempt_at',now()),state=CASE WHEN paid+p_amount/100.0=(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0) THEN 'completed' ELSE 'active' END,next_charge_at=CASE WHEN paid+p_amount/100.0=(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0) THEN NULL ELSE p_next_charge_at END WHERE provider='bepaid' AND provider_subscription_id=own.provider_subscription_id AND order_id=o.id AND (paid+p_amount/100.0=(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0) OR coalesce(meta->>'last_failed_operation_at','')='' OR (meta->>'last_failed_operation_at')::timestamptz<=p_paid_at);
 IF own.last_failure_uid IS NOT NULL AND own.failure_previous_status IN ('active','trial') AND p_paid_at>=own.last_failure_at THEN
   SELECT CASE WHEN access_end_at<=now() THEN 'expired' ELSE own.failure_previous_status END INTO restore_status FROM public.subscriptions_v2 WHERE id=own.subscription_v2_id FOR UPDATE;
   UPDATE public.subscriptions_v2 s SET status=restore_status,charge_attempts=0,meta=s.meta||jsonb_build_object('last_charge_attempt_success',true,'last_charge_attempt_at',now())
   WHERE s.id=own.subscription_v2_id AND s.status::text='past_due' AND s.meta->>'last_failed_transaction_uid'=own.last_failure_uid
   AND (s.access_end_at<=now() OR NOT EXISTS(SELECT 1 FROM public.subscriptions_v2 other WHERE other.id<>s.id AND other.user_id=s.user_id AND other.product_id=s.product_id AND other.status::text IN ('active','trial','past_due')));
 END IF;
 UPDATE public.payment_links SET status='completed',current_uses=1 WHERE id=p_link;
 INSERT INTO public.audit_logs(actor_type,action,target_user_id,meta) VALUES('system','installment.replacement_receipt',o.user_id,jsonb_build_object('order_id',o.id,'payment_id',pid,'link_id',p_link,'amount_minor',p_amount,'new_orders',0,'changes_access',false));
 UPDATE public.payment_reconcile_queue SET status='materialized',processed_order_id=o.id,processed_at=now(),last_error=NULL WHERE bepaid_uid=p_uid AND status IN ('pending','error');
 RETURN jsonb_build_object('success',true,'payment_id',pid,'remaining_minor',round(((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0)-paid)*100)-p_amount);
END $$;
REVOKE ALL ON FUNCTION public.record_installment_replacement_receipt_v1(uuid,text,bigint,text,timestamptz,text,timestamptz,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_installment_replacement_receipt_v1(uuid,text,bigint,text,timestamptz,text,timestamptz,uuid) TO service_role;

CREATE FUNCTION public.finish_installment_replacement_cancel_v1(p_link uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' AS $$
DECLARE family uuid[]; own public.installment_replacement_links%ROWTYPE; o public.orders_v2%ROWTYPE; l public.payment_links%ROWTYPE; paid numeric;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO o FROM public.orders_v2 WHERE id=own.order_id FOR UPDATE;
 family:=public.installment_replacement_family_v1(own.order_id);
 SELECT * INTO l FROM public.payment_links WHERE id=p_link FOR UPDATE;
 IF l.meta->'repayment'->>'checkout_state' IS DISTINCT FROM 'cancel_pending' THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE order_id=o.id AND state NOT IN ('canceled','cancelled','failed','expired','completed','terminated'))
 OR EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=ANY(family) AND NOT coalesce(is_deleted,false) AND status::text IN ('pending','processing','refunded','partially_refunded')) THEN RETURN false; END IF;
 SELECT coalesce(sum(amount),0) INTO paid FROM (SELECT DISTINCT ON(provider,coalesce(provider_payment_id,id::text)) amount FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false) ORDER BY provider,coalesce(provider_payment_id,id::text),id) x;
 IF round(((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0)-paid)*100)<>own.remaining_minor THEN RETURN false; END IF;
 UPDATE public.installment_replacement_links SET state='ready' WHERE link_id=p_link AND state='cancel_pending';
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE public.payment_links SET meta=jsonb_set(meta,'{repayment,checkout_state}','"draft"'::jsonb) WHERE id=p_link;
 INSERT INTO public.audit_logs(actor_type,action,target_user_id,meta) VALUES('system','installment.replacement_provider_cancel_confirmed',o.user_id,jsonb_build_object('link_id',p_link,'order_id',o.id));
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.finish_installment_replacement_cancel_v1(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finish_installment_replacement_cancel_v1(uuid) TO service_role;

-- Keep native financial recomputation consistent without inventing net payments.
CREATE FUNCTION public.installment_replacement_family_read_v1(p_root uuid) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp SET statement_timeout='15s' AS $$
DECLARE root public.orders_v2%ROWTYPE; family uuid[];
BEGIN
 SELECT * INTO root FROM public.orders_v2 WHERE id=p_root;
 IF NOT FOUND THEN RAISE EXCEPTION 'installment_family_root_missing'; END IF;
 WITH RECURSIVE tree(id) AS (SELECT p_root UNION SELECT o.id FROM public.orders_v2 o JOIN tree t ON o.meta->>'parent_order_id'=t.id::text)
 SELECT array_agg(id ORDER BY id) INTO family FROM tree;
 IF cardinality(family)>1000 THEN RAISE EXCEPTION 'installment_family_too_large'; END IF;
 IF EXISTS(SELECT 1 FROM public.orders_v2 c WHERE c.id=ANY(family) AND c.id<>p_root AND (
 c.user_id IS DISTINCT FROM root.user_id OR c.product_id IS DISTINCT FROM root.product_id OR c.tariff_id IS DISTINCT FROM root.tariff_id OR c.currency IS DISTINCT FROM root.currency OR coalesce(c.is_deleted,false)
 OR coalesce(c.meta->>'manual_review','false')<>'false' OR coalesce(c.meta->>'refund_candidate','false')<>'false' OR coalesce(c.meta->>'do_not_grant_access','false')<>'false'
 OR c.meta->>'source' IS DISTINCT FROM 'bepaid_rebill' OR c.meta->>'payment_flow' IS DISTINCT FROM 'bepaid_subscription_charge'
 OR root.bepaid_subscription_id IS NULL OR c.bepaid_subscription_id IS DISTINCT FROM root.bepaid_subscription_id
 OR NOT EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.order_id=c.id AND p.provider='bepaid' AND p.provider_payment_id=c.meta->>'materialized_from_payment_uid' AND p.status::text IN ('succeeded','refunded','partially_refunded') AND NOT coalesce(p.is_deleted,false))))
 OR EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.order_id=ANY(family) AND (p.user_id IS DISTINCT FROM root.user_id OR p.currency IS DISTINCT FROM root.currency)) THEN RAISE EXCEPTION 'installment_family_identity_mismatch'; END IF;
 RETURN family;
END $$;
REVOKE ALL ON FUNCTION public.installment_replacement_family_read_v1(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.installment_replacement_family_read_v1(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.compute_order_financial_state(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order              orders_v2%ROWTYPE;
  v_canonical          text[] := public.canonical_payment_providers();
  v_final_price        numeric(10,2);
  v_rounding_minor     integer := 0;
  v_family             uuid[] := ARRAY[p_order_id];
  v_order_currency     text;
  v_current_status     order_status;
  v_currency_mixed     boolean := false;
  v_ignored_count      integer := 0;
  v_active_parents     integer := 0;
  v_succeeded_parents  integer := 0;
  v_had_refunds        boolean := false;
  v_gross_paid         numeric(14,2) := 0;
  v_effective_refunds  numeric(14,2) := 0;
  v_net_paid           numeric(14,2) := 0;
  v_refund_exceeds     boolean := false;
  v_recommended_text   text := NULL;
  v_guard_reason       text := NULL;
BEGIN
  SELECT * INTO v_order FROM public.orders_v2 WHERE id = p_order_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found', 'order_id', p_order_id);
  END IF;

  IF EXISTS(SELECT 1 FROM public.installment_replacement_links WHERE order_id=p_order_id) THEN
    v_family:=public.installment_replacement_family_read_v1(p_order_id);
  END IF;
  v_final_price    := COALESCE(v_order.final_price, 0);
  v_order_currency := UPPER(COALESCE(v_order.currency, 'BYN'));
  v_current_status := v_order.status;

  SELECT COUNT(*) INTO v_ignored_count
  FROM public.payments_v2 p
  WHERE p.order_id = ANY(v_family)
    AND p.is_deleted = false
    AND p.deleted_at IS NULL
    AND (p.provider IS NULL OR NOT (p.provider = ANY (v_canonical)));

  SELECT EXISTS (
    SELECT 1 FROM public.payments_v2 p
    WHERE p.order_id = ANY(v_family)
      AND p.is_deleted = false
      AND p.deleted_at IS NULL
      AND p.provider = ANY (v_canonical)
      AND COALESCE(p.transaction_type,'payment') <> 'refund'
      AND UPPER(COALESCE(p.currency, v_order_currency)) <> v_order_currency
  ) INTO v_currency_mixed;

  SELECT
    COUNT(*) FILTER (WHERE p.status = 'succeeded'),
    COUNT(*),
    COALESCE(SUM(p.amount) FILTER (WHERE p.status = 'succeeded'), 0)
  INTO v_succeeded_parents, v_active_parents, v_gross_paid
  FROM public.payments_v2 p
  WHERE p.order_id = ANY(v_family)
    AND p.is_deleted = false
    AND p.deleted_at IS NULL
    AND p.provider = ANY (v_canonical)
    AND COALESCE(p.transaction_type,'payment') <> 'refund';

  -- Per-parent refund with STRICT scope:
  --   refund.order_id = parent.order_id (== p_order_id)
  --   refund.provider ∈ canonical
  --   refund.currency = parent.currency AND = order.currency
  --   refund.status = 'succeeded'
  --   NOT deleted
  -- Over-refund on any parent → guard: refund_exceeds_parent.
  WITH parents AS (
    SELECT p.id, p.amount, p.refunded_amount, p.status,
           UPPER(COALESCE(p.currency, v_order_currency)) AS parent_currency
    FROM public.payments_v2 p
    WHERE p.order_id = ANY(v_family)
      AND p.is_deleted = false
      AND p.deleted_at IS NULL
      AND p.provider = ANY (v_canonical)
      AND COALESCE(p.transaction_type,'payment') <> 'refund'
  ),
  child_refunds AS (
    SELECT
      r.reference_payment_id AS parent_id,
      COALESCE(SUM(r.amount), 0) AS refunded_sum,
      COUNT(*) AS refund_rows
    FROM public.payments_v2 r
    JOIN parents pr ON pr.id = r.reference_payment_id
    WHERE r.order_id = ANY(v_family)
      AND r.is_deleted = false
      AND r.deleted_at IS NULL
      AND r.provider = ANY (v_canonical)
      AND COALESCE(r.transaction_type,'payment') = 'refund'
      AND r.status = 'succeeded'
      AND UPPER(COALESCE(r.currency, v_order_currency)) = v_order_currency
      AND UPPER(COALESCE(r.currency, v_order_currency)) = pr.parent_currency
    GROUP BY r.reference_payment_id
  ),
  per_parent AS (
    SELECT
      p.id, p.amount, p.status,
      CASE
        WHEN cr.refund_rows IS NOT NULL AND cr.refund_rows > 0 THEN cr.refunded_sum
        ELSE COALESCE(p.refunded_amount, 0)
      END AS effective_refund
    FROM parents p
    LEFT JOIN child_refunds cr ON cr.parent_id = p.id
  )
  SELECT
    COALESCE(SUM(effective_refund) FILTER (WHERE status = 'succeeded'), 0),
    EXISTS (SELECT 1 FROM per_parent WHERE effective_refund > 0),
    EXISTS (SELECT 1 FROM per_parent WHERE effective_refund > amount + 0.005)
  INTO v_effective_refunds, v_had_refunds, v_refund_exceeds
  FROM per_parent;

  IF v_currency_mixed THEN
    v_recommended_text := NULL;
    v_guard_reason     := 'currency_mixed';
    RETURN jsonb_build_object(
      'ok', true, 'order_id', v_order.id, 'currency', v_order_currency,
      'currency_mixed', true, 'final_price', v_final_price,
      'gross_paid', v_gross_paid, 'effective_refunds', v_effective_refunds,
      'net_paid', NULL, 'had_refunds', v_had_refunds,
      'active_parent_count', v_active_parents,
      'succeeded_parent_count', v_succeeded_parents,
      'ignored_non_canonical_count', v_ignored_count,
      'current_status', v_current_status::text,
      'recommended_status', NULL, 'guard_reason', v_guard_reason,
      'refund_exceeds_parent', v_refund_exceeds
    );
  END IF;

  IF v_refund_exceeds THEN
    RETURN jsonb_build_object(
      'ok', true, 'order_id', v_order.id, 'currency', v_order_currency,
      'currency_mixed', false, 'final_price', v_final_price,
      'gross_paid', v_gross_paid, 'effective_refunds', v_effective_refunds,
      'net_paid', NULL, 'had_refunds', v_had_refunds,
      'active_parent_count', v_active_parents,
      'succeeded_parent_count', v_succeeded_parents,
      'ignored_non_canonical_count', v_ignored_count,
      'current_status', v_current_status::text,
      'recommended_status', NULL,
      'guard_reason', 'refund_exceeds_parent',
      'refund_exceeds_parent', true
    );
  END IF;

  IF v_order.product_id='e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid AND coalesce(v_order.meta ? 'zg27_installment',false) THEN
    SELECT coalesce(sum(minor),0) INTO v_rounding_minor FROM public.installment_rounding_adjustments WHERE order_id=p_order_id;
  END IF;
  v_net_paid := GREATEST(v_gross_paid - v_effective_refunds, 0);

  IF v_current_status IN ('canceled','needs_mapping','lead') THEN
    v_recommended_text := NULL;
    v_guard_reason     := 'historical_conflict';
  ELSIF v_succeeded_parents = 0 AND v_gross_paid = 0 THEN
    v_recommended_text := NULL;
    v_guard_reason     := 'no_activity';
  ELSIF v_had_refunds AND v_net_paid <= 0 THEN
    v_recommended_text := 'refunded';
  ELSIF v_had_refunds AND v_final_price > 0 AND v_net_paid < v_final_price THEN
    -- Partial refund: paid something, refunded something, remainder < final_price.
    v_recommended_text := 'partial_refund';
  ELSIF v_final_price > 0 AND v_net_paid + v_rounding_minor/100.0 >= v_final_price THEN
    v_recommended_text := 'paid';
  ELSIF v_net_paid > 0 THEN
    v_recommended_text := 'partial';
  ELSE
    v_recommended_text := NULL;
    v_guard_reason     := 'indeterminate';
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'order_id', v_order.id, 'currency', v_order_currency,
    'currency_mixed', false, 'final_price', v_final_price,
    'gross_paid', v_gross_paid, 'effective_refunds', v_effective_refunds,
    'net_paid', v_net_paid, 'had_refunds', v_had_refunds,
    'active_parent_count', v_active_parents,
    'succeeded_parent_count', v_succeeded_parents,
    'ignored_non_canonical_count', v_ignored_count,
    'current_status', v_current_status::text,
    'recommended_status', v_recommended_text,
    'guard_reason', v_guard_reason,
    'refund_exceeds_parent', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compute_order_financial_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_order_financial_state(uuid) TO service_role;


-- These functions were intended as server RPCs; revoke separate inherited historical browser grants.
REVOKE ALL ON FUNCTION public.compute_order_financial_state(uuid) FROM anon,authenticated;
REVOKE ALL ON FUNCTION public.recalc_order_totals(uuid,text,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.recalc_order_totals(uuid,text,uuid) TO service_role;

-- Recovery never removes an order hold merely because time passed.
CREATE FUNCTION public.recover_installment_replacement_v1(p_actor uuid,p_link uuid,p_mode text,p_evidence text DEFAULT '',p_proof jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' SET statement_timeout='15s' AS $$
DECLARE own public.installment_replacement_links%ROWTYPE; o public.orders_v2%ROWTYPE; l public.payment_links%ROWTYPE;
 c public.installment_checkout_recovery_cases%ROWTYPE; family uuid[]; proof_state text; checkout_at timestamptz; created_case boolean := false;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR p_actor IS NULL OR public.has_admin_section_access(p_actor,'payments','edit') IS DISTINCT FROM true THEN RAISE EXCEPTION 'repayment_forbidden'; END IF;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link;
 IF NOT FOUND THEN RAISE EXCEPTION 'replacement_ownership_unproven'; END IF;
 SELECT * INTO o FROM public.orders_v2 WHERE id=own.order_id FOR UPDATE;
 family:=public.installment_replacement_family_v1(o.id);
 SELECT * INTO l FROM public.payment_links WHERE id=p_link FOR UPDATE;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link FOR UPDATE;
 IF l.user_id IS DISTINCT FROM o.user_id OR l.product_id IS DISTINCT FROM o.product_id OR l.tariff_id IS DISTINCT FROM o.tariff_id OR l.currency IS DISTINCT FROM o.currency OR o.currency<>'BYN' OR l.meta->'repayment'->>'original_order_id' IS DISTINCT FROM o.id::text OR l.meta->'repayment'->'schedule_minor' IS DISTINCT FROM own.schedule_minor OR (l.meta->'repayment'->>'remaining_minor')::bigint IS DISTINCT FROM own.remaining_minor OR l.status NOT IN ('active','expired') THEN RAISE EXCEPTION 'repayment_recovery_identity'; END IF;
 IF EXISTS(SELECT 1 FROM public.zg27_charge_claims WHERE order_id=o.id AND state IN ('reserved','dispatched','unknown'))
 OR EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=ANY(family) AND NOT coalesce(is_deleted,false) AND (status::text IN ('pending','processing','refunded','partially_refunded') OR coalesce(refunded_amount,0)>0 OR meta->>'payment_link_id'=p_link::text))
 OR EXISTS(SELECT 1 FROM public.payment_reconcile_queue WHERE (tracking_id='repayment:'||p_link::text||':order:'||o.id::text OR tracking_id LIKE 'repayment:'||p_link::text||':order:'||o.id::text||':attempt:%') AND (status IN ('pending','processing') OR status_normalized IN ('successful','succeeded','settled','authorized'))) THEN RAISE EXCEPTION 'repayment_uncertain_charge_hold'; END IF;
 IF EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE subscription_v2_id=own.subscription_v2_id AND state NOT IN ('canceled','cancelled','failed','expired','completed','terminated') AND provider_subscription_id IS DISTINCT FROM own.provider_subscription_id) THEN RAISE EXCEPTION 'repayment_live_mandate_requires_reconciliation'; END IF;
 IF EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=o.id AND status::text IN ('pending','failed')) THEN RAISE EXCEPTION 'repayment_recovery_schedule_changed'; END IF;
 IF round((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)
   -coalesce((SELECT sum(amount) FROM (SELECT DISTINCT ON(provider,coalesce(provider_payment_id,id::text)) amount FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false) ORDER BY provider,coalesce(provider_payment_id,id::text),id) x),0))*100)
   -coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)<>own.remaining_minor THEN RAISE EXCEPTION 'repayment_quote_changed'; END IF;
 IF EXISTS(SELECT 1 FROM public.payment_links other WHERE other.id<>p_link AND other.meta->'repayment'->>'original_order_id'=o.id::text AND other.status='active' AND (other.expires_at IS NULL OR other.expires_at>now()))
 OR EXISTS(SELECT 1 FROM public.installment_replacement_links other WHERE other.link_id<>p_link AND other.order_id=o.id AND (other.checkout_attempt_id IS NOT NULL OR other.state IN ('checkout_pending','unknown','cancel_pending'))) THEN RAISE EXCEPTION 'repayment_active_link_exists'; END IF;
 proof_state:=p_proof->>'state';
 IF p_mode IN ('bank_pending','bank_terminal') THEN
   IF l.meta->'repayment'->>'payment_type' IS DISTINCT FROM 'subscription' OR jsonb_array_length(own.schedule_minor)<2 THEN RAISE EXCEPTION 'repayment_recovery_bank_proof'; END IF;
   IF own.provider_subscription_id IS NULL OR p_proof->>'id' IS DISTINCT FROM own.provider_subscription_id
    OR p_proof->>'tracking_id' IS DISTINCT FROM 'repayment:'||p_link::text||':order:'||o.id::text||':attempt:'||own.checkout_attempt_id::text
    OR p_proof->>'zero_paid' IS DISTINCT FROM 'true' OR p_proof->>'currency' IS DISTINCT FROM 'BYN'
    OR p_proof->>'infinite' IS DISTINCT FROM 'false' OR (p_proof->>'billing_cycles')::int IS DISTINCT FROM jsonb_array_length(own.schedule_minor)
    OR (p_proof->>'interval_days')::int IS DISTINCT FROM own.interval_days
    OR (p_proof->>'amount')::bigint IS DISTINCT FROM (own.schedule_minor->>0)::bigint THEN RAISE EXCEPTION 'repayment_recovery_bank_proof'; END IF;
 END IF;
 IF p_mode='bank_pending' THEN
   IF proof_state IS NULL OR proof_state NOT IN ('pending','redirecting') OR coalesce(p_proof->>'checkout_url','') !~ '^https://checkout[.]bepaid[.]by/'
    OR (own.checkout_url IS NOT NULL AND own.checkout_url IS DISTINCT FROM p_proof->>'checkout_url') THEN RAISE EXCEPTION 'repayment_recovery_bank_proof'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=own.provider_subscription_id AND order_id=o.id AND user_id=o.user_id AND subscription_v2_id=own.subscription_v2_id) THEN RAISE EXCEPTION 'repayment_recovery_provider_binding_requires_review'; END IF;
   checkout_at:=coalesce(own.checkout_created_at,own.provider_dispatched_at);
   IF checkout_at IS NULL THEN RAISE EXCEPTION 'repayment_recovery_bank_proof'; END IF;
   UPDATE public.installment_replacement_links SET state='ready',checkout_url=p_proof->>'checkout_url',checkout_created_at=checkout_at WHERE link_id=p_link;
   UPDATE public.payment_links SET status='active',expires_at=now()+interval '7 days',meta=jsonb_set(meta,'{repayment}',(meta->'repayment')||jsonb_build_object('checkout_state','ready','checkout_url',p_proof->>'checkout_url','checkout_created_at',checkout_at,'provider_subscription_id',own.provider_subscription_id)) WHERE id=p_link;
   INSERT INTO public.audit_logs(actor_type,actor_user_id,action,target_user_id,meta) VALUES('user',p_actor,'installment.recovery_provider_pending',o.user_id,jsonb_build_object('order_id',o.id,'link_id',p_link,'provider_get_verified',true,'new_provider_calls',0,'changes_access',false));
   RETURN jsonb_build_object('success',true,'recovery','provider_pending_reused');
 ELSIF p_mode='not_dispatched' THEN
   IF own.state='ready' AND own.checkout_attempt_id IS NULL AND own.provider_dispatched_at IS NULL AND own.provider_subscription_id IS NULL AND own.checkout_url IS NULL AND l.expires_at>now() THEN RETURN jsonb_build_object('success',true,'recovery','already_ready'); END IF;
   IF own.provider_dispatched_at IS NOT NULL OR own.provider_subscription_id IS NOT NULL OR own.checkout_url IS NOT NULL THEN RAISE EXCEPTION 'repayment_recovery_bank_proof_required'; END IF;
 ELSIF p_mode='bank_terminal' THEN
   IF proof_state IS NULL OR proof_state NOT IN ('canceled','cancelled','expired') THEN RAISE EXCEPTION 'repayment_recovery_bank_proof'; END IF;
 ELSIF p_mode='bank_document' THEN
   IF own.provider_subscription_id IS NOT NULL OR p_evidence !~ '^BANKCASE:[A-Za-z0-9._:-]{3,150}$' THEN RAISE EXCEPTION 'repayment_recovery_bank_proof_required'; END IF;
 ELSE RAISE EXCEPTION 'repayment_recovery_invalid_mode'; END IF;
 SELECT * INTO c FROM public.installment_checkout_recovery_cases WHERE link_id=p_link AND recovery_version=own.recovery_version AND checkout_attempt_id IS NOT DISTINCT FROM own.checkout_attempt_id FOR UPDATE;
 IF NOT FOUND THEN
   INSERT INTO public.installment_checkout_recovery_cases(link_id,order_id,checkout_attempt_id,recovery_version,expected_provider_id,proof_kind,evidence_reference,first_actor,approved)
   VALUES(p_link,o.id,own.checkout_attempt_id,own.recovery_version,own.provider_subscription_id,p_mode,coalesce(p_evidence,''),p_actor,p_mode<>'bank_document') RETURNING * INTO c;
   created_case:=true;
 ELSIF c.proof_kind IS DISTINCT FROM p_mode OR c.evidence_reference IS DISTINCT FROM coalesce(p_evidence,'') OR c.expected_provider_id IS DISTINCT FROM own.provider_subscription_id THEN RAISE EXCEPTION 'repayment_recovery_case_changed'; END IF;
 IF c.consumed THEN RETURN jsonb_build_object('success',true,'recovery','already_recovered'); END IF;
 IF p_mode='bank_document' AND NOT c.approved THEN
   IF c.first_actor=p_actor THEN
     IF created_case THEN INSERT INTO public.audit_logs(actor_type,actor_user_id,action,target_user_id,meta) VALUES('user',p_actor,'installment.recovery_first_approval',o.user_id,jsonb_build_object('link_id',p_link,'case_id',c.id,'evidence_reference',p_evidence,'bank_confirmed_no_live_mandate_or_money',true)); END IF;
     RETURN jsonb_build_object('success',true,'recovery','second_admin_required');
   END IF;
   UPDATE public.installment_checkout_recovery_cases SET second_actor=p_actor,approved=true WHERE id=c.id AND NOT approved AND NOT consumed RETURNING * INTO c;
 END IF;
 IF NOT c.approved THEN RAISE EXCEPTION 'repayment_recovery_second_admin_required'; END IF;
 IF p_mode='bank_terminal' THEN UPDATE public.provider_subscriptions SET state=proof_state,next_charge_at=NULL WHERE provider='bepaid' AND provider_subscription_id=own.provider_subscription_id AND order_id=o.id AND user_id=o.user_id; END IF;
 UPDATE public.installment_replacement_links SET state='ready',provider_subscription_id=NULL,checkout_attempt_id=NULL,checkout_url=NULL,checkout_created_at=NULL,provider_dispatched_at=NULL,recovery_version=recovery_version+1 WHERE link_id=p_link;
 UPDATE public.payment_links SET status='active',expires_at=now()+interval '7 days',meta=jsonb_set(meta,'{repayment}',((meta->'repayment')-ARRAY['checkout_attempt_id','checkout_started_at','checkout_created_at','checkout_url','provider_subscription_id','checkout_token','checkout_error','orphan_provider_subscription_id']::text[])||jsonb_build_object('checkout_state','draft')) WHERE id=p_link;
 UPDATE public.installment_checkout_recovery_cases SET consumed=true WHERE id=c.id;
 INSERT INTO public.audit_logs(actor_type,actor_user_id,action,target_user_id,meta) VALUES('user',p_actor,'installment.recovery_applied',o.user_id,jsonb_build_object('order_id',o.id,'link_id',p_link,'case_id',c.id,'proof_kind',p_mode,'first_actor',c.first_actor,'second_actor',c.second_actor,'changes_access',false,'payments_changed',false));
 RETURN jsonb_build_object('success',true,'recovery','checkout_reset');
END $$;
REVOKE ALL ON FUNCTION public.recover_installment_replacement_v1(uuid,uuid,text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.recover_installment_replacement_v1(uuid,uuid,text,text,jsonb) TO service_role;

-- Preserve finite-purchase referral semantics for graph-backed orders too.
create or replace function public.referral_credit_subscription_payment()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare v_order public.orders_v2%rowtype; v_settings public.referral_program_settings%rowtype;
  v_profile_id uuid; v_discount_bps integer; v_earn bigint; v_mode text;
  v_original public.referral_customer_credit_entries%rowtype;
begin
  -- A verified finite replacement is purchase debt, not a new subscription discount.
  if coalesce(new.meta->>'replacement_receipt','false')='true' then
    if exists(select 1 from public.installment_replacement_links x where x.link_id=(new.meta->>'payment_link_id')::uuid and x.order_id=new.order_id) then return new; end if;
  end if;
  if new.status::text = 'refunded' then
    select * into v_original from public.referral_customer_credit_entries
      where source_payment_id = new.id and entry_type = 'subscription_earn';
    if v_original.id is not null then
      insert into public.referral_customer_credit_entries(
        profile_id, amount_minor, entry_type, status, source_order_id, reversal_of_entry_id, metadata
      ) values (
        v_original.profile_id, -abs(v_original.amount_minor), 'refund_reversal', 'posted',
        v_original.source_order_id, v_original.id, jsonb_build_object('refunded_payment_id', new.id)
      ) on conflict (reversal_of_entry_id) do nothing;
    end if;
    return new;
  end if;
  if new.status::text <> 'succeeded' or new.order_id is null or coalesce(new.amount,0) <= 0 then return new; end if;
  if exists (select 1 from public.referral_customer_credit_entries where source_payment_id = new.id) then return new; end if;
  select * into v_order from public.orders_v2 where id = new.order_id;
  if v_order.id is null or v_order.profile_id is null then return new; end if;
  -- Finite internal installments are purchases: their immediate discount remains active.
  if coalesce(v_order.meta->'installment'->>'as_finite_subscription','false') = 'true' then return new; end if;
  if coalesce(v_order.meta->>'payment_type','') <> 'subscription' and not coalesce(new.is_recurring,false) then return new; end if;
  if not exists (select 1 from public.referral_relationships where referred_profile_id = v_order.profile_id and status = 'active') then return new; end if;
  select * into v_settings from public.referral_program_settings where singleton;
  if not coalesce(v_settings.is_enabled,false) or not coalesce(v_settings.tracking_enabled,false) then return new; end if;
  select referral_settings_mode,
    case referral_settings_mode when 'disabled' then 0 when 'custom' then coalesce(referral_customer_discount_percent_bps,v_settings.customer_discount_percent_bps)
      else v_settings.customer_discount_percent_bps end
    into v_mode, v_discount_bps from public.products_v2 where id = v_order.product_id;
  v_discount_bps := coalesce(v_discount_bps,0);
  if v_discount_bps <= 0 then return new; end if;
  v_earn := round(new.amount * 100 * v_discount_bps::numeric / 10000)::bigint;
  if v_earn <= 0 then return new; end if;
  insert into public.referral_customer_credit_entries(
    profile_id, amount_minor, entry_type, status, source_payment_id, source_order_id, metadata
  ) values (
    v_order.profile_id, v_earn, 'subscription_earn', 'posted', new.id, v_order.id,
    jsonb_build_object('discount_percent_bps',v_discount_bps,'rule',v_mode,'payment_is_recurring',coalesce(new.is_recurring,false))
  ) on conflict (source_payment_id) do nothing;
  return new;
end $$;
REVOKE ALL ON FUNCTION public.referral_credit_subscription_payment() FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.record_installment_replacement_failure_v1(p_link uuid,p_attempt uuid,p_sub uuid,p_provider text,p_uid text,p_amount bigint,p_currency text,p_at timestamptz,p_error text,p_amount_known boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' SET statement_timeout='15s' AS $$
DECLARE own public.installment_replacement_links%ROWTYPE; o public.orders_v2%ROWTYPE; l public.payment_links%ROWTYPE; sub public.subscriptions_v2%ROWTYPE; previous_status text; result jsonb;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link;
 IF NOT FOUND THEN RAISE EXCEPTION 'replacement_ownership_unproven'; END IF;
 SELECT * INTO o FROM public.orders_v2 WHERE id=own.order_id FOR UPDATE;
 SELECT * INTO l FROM public.payment_links WHERE id=p_link FOR UPDATE;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link FOR UPDATE;
 IF p_attempt IS NULL OR p_attempt IS DISTINCT FROM own.checkout_attempt_id OR own.provider_dispatched_at IS NULL OR own.state NOT IN ('ready','checkout_pending','unknown')
 OR p_sub IS DISTINCT FROM own.subscription_v2_id OR jsonb_array_length(own.schedule_minor)<2 OR coalesce(p_provider,'')=''
 OR (own.provider_subscription_id IS NOT NULL AND own.provider_subscription_id IS DISTINCT FROM p_provider)
 OR l.user_id IS DISTINCT FROM o.user_id OR l.product_id IS DISTINCT FROM o.product_id OR l.tariff_id IS DISTINCT FROM o.tariff_id
 OR l.meta->'repayment'->>'subscription_v2_id' IS DISTINCT FROM own.subscription_v2_id::text
 OR (p_amount_known AND p_amount IS DISTINCT FROM (own.schedule_minor->>0)::bigint) THEN RAISE EXCEPTION 'replacement_failure_identity'; END IF;
 SELECT * INTO sub FROM public.subscriptions_v2 WHERE id=p_sub FOR UPDATE;
 IF sub.order_id IS DISTINCT FROM o.id OR sub.user_id IS DISTINCT FROM o.user_id OR sub.product_id IS DISTINCT FROM o.product_id OR sub.tariff_id IS DISTINCT FROM o.tariff_id THEN RAISE EXCEPTION 'replacement_failure_identity'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('replacement-provider:'||p_provider,0));
 INSERT INTO public.provider_subscriptions(provider,provider_subscription_id,subscription_v2_id,order_id,user_id,profile_id,state,amount_cents,currency,interval_days,meta)
 SELECT 'bepaid',p_provider,p_sub,o.id,o.user_id,o.profile_id,'pending',(own.schedule_minor->>0)::bigint,'BYN',own.interval_days,
 jsonb_build_object('tracking_id','repayment:'||p_link::text||':order:'||o.id::text||':attempt:'||p_attempt::text,'payment_method','internal_installment','repayment',jsonb_build_object('contract_version',1,'payment_link_id',p_link,'original_order_id',o.id,'schedule_minor',own.schedule_minor,'changes_access',false))
 WHERE NOT EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider) ON CONFLICT DO NOTHING;
 IF (SELECT count(*) FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider)<>1
 OR NOT EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider AND order_id=o.id AND user_id=o.user_id AND subscription_v2_id=p_sub) THEN RAISE EXCEPTION 'replacement_provider_identity'; END IF;
 UPDATE public.installment_replacement_links SET state='ready',provider_subscription_id=p_provider WHERE link_id=p_link;
 previous_status:=CASE WHEN sub.status::text='past_due' AND sub.meta->>'last_failed_transaction_uid'=own.last_failure_uid AND own.failure_previous_status IN ('active','trial') THEN own.failure_previous_status ELSE sub.status::text END;
 result:=public.record_bepaid_failed_attempt_v1(p_sub,p_provider,p_uid,p_amount,p_currency,p_at,p_error,p_amount_known);
 IF coalesce((result->>'success')::boolean,false) AND NOT coalesce((result->>'stale')::boolean,true) AND own.last_failure_uid IS DISTINCT FROM p_uid THEN
   UPDATE public.installment_replacement_links SET last_failure_uid=p_uid,last_failure_at=p_at,failure_previous_status=previous_status WHERE link_id=p_link;
 END IF;
 RETURN result||jsonb_build_object('finite',true);
END $$;
REVOKE ALL ON FUNCTION public.record_installment_replacement_failure_v1(uuid,uuid,uuid,text,text,bigint,text,timestamptz,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_installment_replacement_failure_v1(uuid,uuid,uuid,text,text,bigint,text,timestamptz,text,boolean) TO service_role;
