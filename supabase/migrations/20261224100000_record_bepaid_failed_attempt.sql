-- Prepared only. No provider calls; serializes failure facts with local lifecycle updates.
CREATE FUNCTION public.record_bepaid_failed_attempt_v1(p_sub uuid,p_provider text,p_uid text,p_amount bigint,p_currency text,p_at timestamptz,p_error text,p_amount_known boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' SET statement_timeout='15s' AS $$
DECLARE s public.subscriptions_v2%ROWTYPE; o public.orders_v2%ROWTYPE; p public.payments_v2%ROWTYPE; stale boolean; finite boolean; reused boolean; first_lifecycle boolean; n integer;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 IF coalesce(p_uid,'')='' OR p_at IS NULL OR p_amount IS NULL OR p_amount<0 OR p_at>now()+interval '5 minutes' THEN RAISE EXCEPTION 'invalid_failure_fact'; END IF;
 SELECT * INTO s FROM public.subscriptions_v2 WHERE id=p_sub;
 SELECT * INTO o FROM public.orders_v2 WHERE id=s.order_id FOR UPDATE;
 SELECT * INTO s FROM public.subscriptions_v2 WHERE id=p_sub FOR UPDATE;
 IF s.id IS NULL OR o.id IS NULL OR s.user_id IS DISTINCT FROM o.user_id OR s.product_id IS DISTINCT FROM o.product_id OR s.tariff_id IS DISTINCT FROM o.tariff_id OR o.user_id IS NULL OR p_currency IS DISTINCT FROM o.currency THEN RAISE EXCEPTION 'failure_identity'; END IF;
 PERFORM id FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider AND subscription_v2_id=s.id AND user_id=s.user_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'failure_provider_identity'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('bepaid-failure:'||p_uid,0));
 SELECT * INTO p FROM public.payments_v2 WHERE provider='bepaid' AND provider_payment_id=p_uid FOR UPDATE;
 reused:=FOUND;
 IF reused AND (p.status::text IS DISTINCT FROM 'failed' OR p.user_id IS DISTINCT FROM s.user_id OR p.amount IS NULL OR (p_amount_known AND p.amount*100<>p_amount) OR p.currency IS DISTINCT FROM p_currency OR (p.order_id IS DISTINCT FROM o.id AND NOT (coalesce(p.meta->>'bepaid_subscription_id'=p_provider OR p.meta->>'provider_subscription_id'=p_provider,false) AND EXISTS(SELECT 1 FROM public.orders_v2 old_order WHERE old_order.id=p.order_id AND old_order.user_id=s.user_id)))) THEN RAISE EXCEPTION 'failure_uid_conflict'; END IF;
 first_lifecycle:=NOT reused OR p.meta->>'failed_attempt_at' IS NULL;
 IF reused THEN p_at:=coalesce((p.meta->>'failed_attempt_at')::timestamptz,p_at); END IF;
 finite:=s.meta->>'model'='bepaid_finite_subscription' OR s.meta->'installment'->>'model'='bepaid_finite_subscription' OR CASE WHEN coalesce(s.meta->>'installment_count','') ~ '^[0-9]{1,3}$' THEN (s.meta->>'installment_count')::int>=2 ELSE false END;
 finite:=coalesce(finite,false);
 IF NOT reused THEN
 INSERT INTO public.payments_v2(order_id,user_id,profile_id,amount,currency,status,provider,provider_payment_id,origin,is_recurring,paid_at,error_message,meta)
 VALUES(o.id,s.user_id,o.profile_id,p_amount/100.0,p_currency,'failed','bepaid',p_uid,'bepaid',true,NULL,left(p_error,500),jsonb_build_object('bepaid_subscription_id',p_provider,'provider_managed',true,'failed_attempt_at',p_at,'attempted_amount_unknown',NOT p_amount_known)) RETURNING * INTO p;
 ELSIF first_lifecycle THEN
 UPDATE public.payments_v2 SET meta=coalesce(meta,'{}')||jsonb_build_object('failed_attempt_at',p_at,'attempted_amount_unknown',p.amount=0 AND NOT p_amount_known) WHERE id=p.id RETURNING * INTO p;
 END IF;
 stale:=(reused AND NOT first_lifecycle AND s.status::text<>'past_due') OR coalesce(o.is_deleted,false) OR o.status::text IN ('canceled','refunded') OR (coalesce(s.meta->>'last_failed_operation_at','')<>'' AND (s.meta->>'last_failed_operation_at')::timestamptz>p_at) OR EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=p_provider AND state IN ('canceled','cancelled','failed','expired','completed','terminated')) OR s.status::text NOT IN ('active','trial','past_due') OR EXISTS(SELECT 1 FROM public.payments_v2 x WHERE x.user_id=s.user_id AND x.status::text='succeeded' AND NOT coalesce(x.is_deleted,false) AND (x.order_id=o.id OR x.meta->>'bepaid_subscription_id'=p_provider OR x.meta->>'provider_subscription_id'=p_provider OR x.meta->>'subscription_v2_id'=s.id::text) AND x.paid_at>=p_at);
 IF NOT stale AND first_lifecycle THEN
 SELECT count(*) INTO n FROM public.payments_v2 WHERE provider='bepaid' AND status::text='failed' AND meta->>'bepaid_subscription_id'=p_provider AND coalesce((meta->>'failed_attempt_at')::timestamptz,created_at)>coalesce((SELECT max(paid_at) FROM public.payments_v2 WHERE user_id=s.user_id AND (order_id=o.id OR meta->>'bepaid_subscription_id'=p_provider OR meta->>'provider_subscription_id'=p_provider OR meta->>'subscription_v2_id'=s.id::text) AND status::text='succeeded' AND NOT coalesce(is_deleted,false)),'-infinity'::timestamptz);
 UPDATE public.subscriptions_v2 SET status='past_due',billing_type='provider_managed',charge_attempts=n,meta=coalesce(meta,'{}')||jsonb_build_object('retry_observability',coalesce(meta->'retry_observability','{}')||jsonb_build_object('current_attempts',n,'failed_attempts',(SELECT count(*) FROM public.payments_v2 WHERE provider='bepaid' AND status::text='failed' AND meta->>'bepaid_subscription_id'=p_provider),'last_attempt_at',p.created_at,'last_attempt_status','failed','source','payments_v2_distinct_provider_payment_id'))||jsonb_build_object('last_charge_attempt_at',p.created_at,'last_failed_operation_at',p_at,'last_charge_attempt_success',false,'last_charge_attempt_error',left(p_error,500),'last_failed_transaction_uid',p_uid) WHERE id=s.id AND (coalesce(meta->>'last_failed_operation_at','')='' OR (meta->>'last_failed_operation_at')::timestamptz<=p_at);
 UPDATE public.provider_subscriptions SET state='failed_attempt',last_error=left(p_error,200),meta=coalesce(meta,'{}')||jsonb_build_object('last_failed_transaction_uid',p_uid,'last_charge_attempt_at',p.created_at,'last_failed_operation_at',p_at,'last_charge_attempt_success',false) WHERE provider='bepaid' AND provider_subscription_id=p_provider AND subscription_v2_id=s.id AND state NOT IN ('canceled','cancelled','failed','expired','completed','terminated') AND (coalesce(meta->>'last_failed_operation_at','')='' OR (meta->>'last_failed_operation_at')::timestamptz<=p_at);
 END IF;
 IF NOT reused THEN INSERT INTO public.audit_logs(actor_type,action,target_user_id,meta) VALUES('system',CASE WHEN finite THEN 'bepaid.subscription.installment_charge_failed' ELSE 'bepaid.subscription.charge_failed' END,s.user_id,jsonb_build_object('transaction_uid',p_uid,'subscription_v2_id',s.id,'stale',stale,'model',coalesce(s.meta->>'model',s.meta->'installment'->>'model'),'retry_pending',NOT stale,'attempted_amount_unknown',NOT p_amount_known)); END IF;
 RETURN jsonb_build_object('success',true,'payment_id',p.id,'processed_order_id',p.order_id,'finite',finite,'stale',stale,'notification_day',(p.created_at AT TIME ZONE 'UTC')::date::text);
END $$;
REVOKE ALL ON FUNCTION public.record_bepaid_failed_attempt_v1(uuid,text,text,bigint,text,timestamptz,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_bepaid_failed_attempt_v1(uuid,text,text,bigint,text,timestamptz,text,boolean) TO service_role;
