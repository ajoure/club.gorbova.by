-- Hotfix 0055: provider_subscriptions has no last_error column.
-- All other function logic is copied unchanged from 0055.
CREATE OR REPLACE FUNCTION public.record_installment_replacement_receipt_v1(p_link uuid,p_uid text,p_amount bigint,p_currency text,p_paid_at timestamptz,p_provider_subscription text DEFAULT NULL,p_next_charge_at timestamptz DEFAULT NULL,p_attempt uuid DEFAULT NULL)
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
 UPDATE public.provider_subscriptions SET meta=coalesce(meta,'{}')||jsonb_build_object('last_charge_attempt_success',true,'last_charge_attempt_at',now()),state=CASE WHEN paid+p_amount/100.0=(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0) THEN 'completed' ELSE 'active' END,next_charge_at=CASE WHEN paid+p_amount/100.0=(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0) THEN NULL ELSE p_next_charge_at END WHERE provider='bepaid' AND provider_subscription_id=own.provider_subscription_id AND order_id=o.id AND (paid+p_amount/100.0=(coalesce((o.meta->'installment'->>'effective_total_byn')::numeric,o.final_price)-coalesce((SELECT minor FROM public.installment_rounding_adjustments WHERE order_id=o.id),0)/100.0) OR coalesce(meta->>'last_failed_operation_at','')='' OR (meta->>'last_failed_operation_at')::timestamptz<=p_paid_at);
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
