CREATE OR REPLACE FUNCTION public.create_existing_installment_payment_link_v1(p_actor_id uuid, p_order_id uuid, p_sub_id uuid, p_order_updated_at timestamp with time zone, p_sub_updated_at timestamp with time zone, p_expected_payments jsonb, p_expected_providers jsonb, p_quote jsonb, p_token text, p_request_id uuid, p_reason text, p_replace_confirmed boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '3s'
 SET statement_timeout TO '15s'
AS $function$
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
  stored_cycles int;
  stored_plan jsonb;
  stored_total int;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'repayment_service_only'; END IF;
  IF p_actor_id IS NULL OR public.has_admin_section_access(p_actor_id, 'payments', 'edit') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'repayment_forbidden';
  END IF;
  SELECT * INTO v_order FROM public.orders_v2 WHERE id=p_order_id FOR UPDATE;
  SELECT * INTO v_sub FROM public.subscriptions_v2 WHERE id=p_sub_id FOR UPDATE;
  -- Only a validated persisted hosted contract can substitute for a missing graph.
  IF NOT EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=p_order_id)
     AND v_order.meta->'installment' IS NULL AND v_order.meta ? 'zg27_installment' THEN
    stored_plan := v_order.meta->'zg27_installment';
    stored_cycles := jsonb_array_length(stored_plan->'amounts_minor');
    stored_total := CASE v_order.tariff_id WHEN '08059eb1-748a-4ad6-8283-e6f1efa2f40f'::uuid THEN 89000 WHEN 'd0fce8c6-473a-49a1-978f-1069d0f012bc'::uuid THEN 129000 ELSE NULL END;
    IF v_order.product_id IS DISTINCT FROM 'e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid
      OR stored_total IS NULL OR v_order.final_price*100 IS DISTINCT FROM stored_total
      OR v_order.meta->>'zg27_mandate_state' IS DISTINCT FROM 'setup_failed'
      OR stored_plan->>'model' IS DISTINCT FROM 'zg27_application_managed_v1'
      OR stored_plan->>'policy_version' IS DISTINCT FROM 'zg27-v1'
      OR stored_plan->>'consent_contract' IS DISTINCT FROM 'hosted_recurring_v1'
      OR stored_plan->>'offer_id' IS NULL OR stored_plan->>'offer_id'=''
      OR stored_plan->>'tier' IS DISTINCT FROM (CASE WHEN stored_total=89000 THEN 'repeat' ELSE 'first' END)
      OR (stored_plan->>'total_minor')::int IS DISTINCT FROM stored_total
      OR (stored_plan->>'interval_days')::int IS DISTINCT FROM 30
      OR (stored_plan->>'first_payment_delay_days')::int IS DISTINCT FROM 0
      OR stored_cycles IS NULL OR stored_cycles NOT IN (2,3)
      OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(stored_plan->'amounts_minor') WITH ORDINALITY a(value,n)
        WHERE value::numeric IS DISTINCT FROM (stored_total/stored_cycles + CASE WHEN n<=stored_total%stored_cycles THEN 1 ELSE 0 END)::numeric)
      THEN RAISE EXCEPTION 'repayment_identity_mismatch'; END IF;
  END IF;
  IF v_order.id IS NULL OR v_sub.id IS NULL OR v_sub.order_id IS DISTINCT FROM v_order.id
    OR v_sub.user_id IS DISTINCT FROM v_order.user_id OR v_sub.product_id IS DISTINCT FROM v_order.product_id
    OR v_sub.tariff_id IS DISTINCT FROM v_order.tariff_id OR v_order.user_id IS NULL
    OR v_order.status::text NOT IN ('paid','partial') OR v_order.currency <> 'BYN'
    OR (NOT EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=p_order_id) AND stored_cycles IS NULL AND (coalesce(v_order.meta->'installment'->>'model','') NOT IN ('bepaid_finite_subscription','historical_manual_installment') OR v_order.meta->'installment'->>'original_order_id' IS DISTINCT FROM p_order_id::text)) THEN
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
  IF v_count>coalesce((SELECT count(*)::int FROM public.installment_payments WHERE order_id=p_order_id AND status::text IN ('pending','failed') HAVING count(*)>0),greatest(1,coalesce(nullif((SELECT count(*)::int FROM public.installment_payments WHERE order_id=p_order_id),0),(v_order.meta->'installment'->>'billing_cycles')::int,stored_cycles)-(SELECT count(*)::int FROM public.payments_v2 WHERE order_id=ANY(v_family) AND status::text='succeeded' AND NOT coalesce(is_deleted,false)))) THEN RAISE EXCEPTION 'repayment_schedule_cannot_grow'; END IF;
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
END $function$;

