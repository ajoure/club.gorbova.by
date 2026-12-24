CREATE TABLE public.installment_replacement_links (
 link_id uuid PRIMARY KEY REFERENCES public.payment_links(id),order_id uuid NOT NULL REFERENCES public.orders_v2(id),
 request_id uuid NOT NULL UNIQUE,state text NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','cancel_pending','checkout_pending','unknown')),remaining_minor bigint NOT NULL CHECK(remaining_minor>0),schedule_minor jsonb NOT NULL,interval_days int NOT NULL CHECK(interval_days BETWEEN 1 AND 366),provider_subscription_id text,checkout_attempt_id uuid,checkout_url text,checkout_created_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.installment_replacement_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.installment_replacement_links FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.installment_replacement_links TO service_role;
CREATE POLICY installment_replacement_service ON public.installment_replacement_links FOR ALL TO service_role USING(true) WITH CHECK(true);
CREATE FUNCTION public.installment_replacement_binding_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.request_id IS DISTINCT FROM OLD.request_id OR NEW.remaining_minor IS DISTINCT FROM OLD.remaining_minor OR NEW.schedule_minor IS DISTINCT FROM OLD.schedule_minor OR NEW.interval_days IS DISTINCT FROM OLD.interval_days
 OR (OLD.provider_subscription_id IS NOT NULL AND NEW.provider_subscription_id IS DISTINCT FROM OLD.provider_subscription_id)
 OR (OLD.checkout_attempt_id IS NOT NULL AND NEW.checkout_attempt_id IS DISTINCT FROM OLD.checkout_attempt_id)
 OR (OLD.checkout_url IS NOT NULL AND NEW.checkout_url IS DISTINCT FROM OLD.checkout_url)
 OR (OLD.checkout_created_at IS NOT NULL AND NEW.checkout_created_at IS DISTINCT FROM OLD.checkout_created_at) THEN RAISE EXCEPTION 'replacement_binding_immutable'; END IF;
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
  v_total := coalesce((v_order.meta->'installment'->>'effective_total_byn')::numeric,v_order.final_price);
  SELECT sum(value::bigint), count(*) INTO v_schedule_total,v_count FROM jsonb_array_elements_text(p_quote->'schedule_minor');
  v_first := (p_quote->'schedule_minor'->>0)::bigint;
  IF EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=p_order_id AND status::text IN ('pending','failed')) AND
   (SELECT sum(round(amount*100)) FROM public.installment_payments WHERE order_id=p_order_id AND status::text IN ('pending','failed')) IS DISTINCT FROM v_schedule_total THEN RAISE EXCEPTION 'repayment_schedule_balance_mismatch'; END IF;
  IF v_paid<=0 OR v_paid>=v_total OR v_count NOT BETWEEN 1 AND 60 OR v_first<100
    OR v_schedule_total IS DISTINCT FROM ((v_total-v_paid)*100)::bigint
    OR (p_quote->>'paid_minor')::bigint IS DISTINCT FROM (v_paid*100)::bigint
    OR p_quote->>'original_order_id' IS DISTINCT FROM p_order_id::text
    OR p_quote->>'subscription_v2_id' IS DISTINCT FROM p_sub_id::text
    OR p_quote->>'payment_type' NOT IN ('one_time','subscription')
    OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_quote->'schedule_minor') n WHERE n.value::bigint<100) THEN
    RAISE EXCEPTION 'repayment_invalid_quote';
  END IF;
  IF v_count>coalesce((SELECT count(*)::int FROM public.installment_payments WHERE order_id=p_order_id AND status::text IN ('pending','failed') HAVING count(*)>0),greatest(1,(v_order.meta->'installment'->>'billing_cycles')::int-(SELECT count(*)::int FROM public.payments_v2 WHERE order_id=ANY(v_family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false)))) THEN RAISE EXCEPTION 'repayment_schedule_cannot_grow'; END IF;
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
  INSERT INTO public.installment_replacement_links(link_id,order_id,request_id,remaining_minor,schedule_minor,interval_days,state)
  VALUES(v_link.id,p_order_id,p_request_id,v_schedule_total,p_quote->'schedule_minor',coalesce((p_quote->>'interval_days')::int,30),CASE WHEN v_link.meta->'repayment'->>'checkout_state'='cancel_pending' THEN 'cancel_pending' ELSE 'ready' END);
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

CREATE FUNCTION public.record_installment_replacement_receipt_v1(p_link uuid,p_uid text,p_amount bigint,p_currency text,p_paid_at timestamptz,p_provider_subscription text DEFAULT NULL,p_next_charge_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' AS $$
DECLARE family uuid[]; own public.installment_replacement_links%ROWTYPE; o public.orders_v2%ROWTYPE; l public.payment_links%ROWTYPE; prior public.payments_v2%ROWTYPE; paid numeric; pid uuid;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link;
 IF NOT FOUND OR own.state<>'ready' THEN RAISE EXCEPTION 'replacement_ownership_unproven'; END IF;
 SELECT * INTO o FROM public.orders_v2 WHERE id=own.order_id FOR UPDATE;
 family:=public.installment_replacement_family_v1(own.order_id);
 SELECT * INTO l FROM public.payment_links WHERE id=p_link FOR UPDATE;
 SELECT * INTO own FROM public.installment_replacement_links WHERE link_id=p_link FOR UPDATE;
 IF own.state<>'ready' THEN RAISE EXCEPTION 'replacement_ownership_unproven'; END IF;
 IF l.user_id IS DISTINCT FROM o.user_id OR coalesce(o.is_deleted,false) OR o.status::text IN ('canceled','refunded')
 OR p_currency IS DISTINCT FROM 'BYN' OR p_amount IS NULL OR p_amount<=0 OR p_paid_at IS NULL OR coalesce(p_uid,'')='' THEN RAISE EXCEPTION 'replacement_receipt_identity'; END IF;
 IF (jsonb_array_length(own.schedule_minor)>1 AND (p_provider_subscription IS NULL OR own.provider_subscription_id IS NULL OR own.provider_subscription_id IS DISTINCT FROM p_provider_subscription))
 OR p_amount IS DISTINCT FROM (own.schedule_minor->>0)::bigint THEN RAISE EXCEPTION 'replacement_receipt_amount'; END IF;
 IF jsonb_array_length(own.schedule_minor)=1 OR p_next_charge_at<=p_paid_at OR p_next_charge_at>p_paid_at+make_interval(days=>own.interval_days*2) THEN p_next_charge_at:=NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('replacement-receipt:'||p_uid,0));
 SELECT * INTO prior FROM public.payments_v2 WHERE provider='bepaid' AND provider_payment_id=p_uid LIMIT 1 FOR UPDATE;
 IF FOUND THEN
 IF prior.order_id IS DISTINCT FROM o.id OR prior.user_id IS DISTINCT FROM o.user_id OR prior.status::text<>'succeeded' OR prior.amount*100<>p_amount OR prior.meta->>'payment_link_id' IS DISTINCT FROM p_link::text THEN RAISE EXCEPTION 'replacement_uid_conflict'; END IF;
 RETURN jsonb_build_object('success',true,'payment_id',prior.id,'reused',true); END IF;
 IF EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=ANY(family) AND NOT coalesce(is_deleted,false) AND (coalesce(refunded_amount,0)>0 OR status::text IN ('pending','processing','refunded','partially_refunded'))) THEN RAISE EXCEPTION 'replacement_money_hold'; END IF;
 SELECT coalesce(sum(amount),0) INTO paid FROM (SELECT DISTINCT ON(provider,coalesce(provider_payment_id,id::text)) amount FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false) ORDER BY provider,coalesce(provider_payment_id,id::text),id) x;
 IF round((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-paid)*100)<p_amount THEN RAISE EXCEPTION 'replacement_above_remaining'; END IF;
 INSERT INTO public.payments_v2(order_id,user_id,profile_id,amount,currency,status,provider,provider_payment_id,paid_at,origin,transaction_type,is_recurring,meta)
 VALUES(o.id,o.user_id,o.profile_id,p_amount/100.0,'BYN','succeeded','bepaid',p_uid,p_paid_at,'bepaid','payment',jsonb_array_length(own.schedule_minor)>1,jsonb_build_object('payment_link_id',p_link,'replacement_receipt',true,'changes_access',false)) RETURNING id INTO pid;
 UPDATE public.orders_v2 SET paid_amount=paid+p_amount/100.0,meta=jsonb_set(coalesce(meta,'{}'),'{installment_progress}',coalesce(meta->'installment_progress','{}')||jsonb_build_object(
 'source','repayment_factual_ledger','model',coalesce(o.meta->'installment'->>'model','schedule_backed_installment_v1'),
 'paid_total_byn',paid+p_amount/100.0,'remaining_total_byn',coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-paid-p_amount/100.0,
 'per_payment_byn',(own.schedule_minor->>0)::numeric/100,'paid_billing_cycles',(SELECT count(DISTINCT (provider,coalesce(provider_payment_id,id::text))) FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false)),
 'billing_cycles',(SELECT count(DISTINCT (provider,coalesce(provider_payment_id,id::text))) FROM public.payments_v2 WHERE order_id=ANY(family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false))+round(((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-paid)*100-p_amount)/(own.schedule_minor->>0)::numeric),
 'next_charge_at',p_next_charge_at,'last_provider_payment_uid',p_uid)) WHERE id=o.id;
 IF paid+p_amount/100.0=coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price) THEN UPDATE public.orders_v2 SET status='paid' WHERE id=o.id;
 UPDATE public.subscriptions_v2 SET meta=jsonb_set(meta,ARRAY['zg27_installment_orders',o.id::text,'completed'],'true'::jsonb,true) WHERE order_id=o.id AND meta->'zg27_installment_orders'->o.id::text IS NOT NULL; ELSE UPDATE public.orders_v2 SET status='partial' WHERE id=o.id; END IF;
 UPDATE public.provider_subscriptions SET state=CASE WHEN paid+p_amount/100.0=coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price) THEN 'completed' ELSE 'active' END,next_charge_at=CASE WHEN paid+p_amount/100.0=coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price) THEN NULL ELSE p_next_charge_at END WHERE provider='bepaid' AND provider_subscription_id=own.provider_subscription_id AND order_id=o.id;
 UPDATE public.payment_links SET status='completed',current_uses=1 WHERE id=p_link;
 INSERT INTO public.audit_logs(actor_type,action,target_user_id,meta) VALUES('system','installment.replacement_receipt',o.user_id,jsonb_build_object('order_id',o.id,'payment_id',pid,'link_id',p_link,'amount_minor',p_amount,'new_orders',0,'changes_access',false));
 RETURN jsonb_build_object('success',true,'payment_id',pid,'remaining_minor',round((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-paid)*100)-p_amount);
END $$;
REVOKE ALL ON FUNCTION public.record_installment_replacement_receipt_v1(uuid,text,bigint,text,timestamptz,text,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_installment_replacement_receipt_v1(uuid,text,bigint,text,timestamptz,text,timestamptz) TO service_role;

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
 IF round((coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-paid)*100)<>own.remaining_minor THEN RETURN false; END IF;
 UPDATE public.installment_replacement_links SET state='ready' WHERE link_id=p_link AND state='cancel_pending';
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE public.payment_links SET meta=jsonb_set(meta,'{repayment,checkout_state}','"draft"'::jsonb) WHERE id=p_link;
 INSERT INTO public.audit_logs(actor_type,action,target_user_id,meta) VALUES('system','installment.replacement_provider_cancel_confirmed',o.user_id,jsonb_build_object('link_id',p_link,'order_id',o.id));
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.finish_installment_replacement_cancel_v1(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finish_installment_replacement_cancel_v1(uuid) TO service_role;
