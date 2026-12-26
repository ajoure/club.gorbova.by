-- Exact initial subscription receipt only. Never creates an order or access.
CREATE OR REPLACE FUNCTION public.settle_bepaid_initial_tracking_receipt_v1(
  p_order_id uuid, p_subscription_id uuid, p_payment jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE
  o public.orders_v2%ROWTYPE;
  s public.subscriptions_v2%ROWTYPE;
  receipt public.payments_v2%ROWTYPE;
  uid text := p_payment->>'provider_payment_id';
  tracking text := 'subv2:'||p_subscription_id::text||':order:'||p_order_id::text;
  result jsonb;
  links integer;
BEGIN
  IF nullif(uid,'') IS NULL OR p_payment->>'provider' IS DISTINCT FROM 'bepaid'
    OR p_payment->>'status' IS DISTINCT FROM 'succeeded'
    OR p_payment#>>'{meta,tracking_id}' IS DISTINCT FROM tracking THEN
    RAISE EXCEPTION 'initial_receipt_invalid';
  END IF;
  -- Same receipt/order lock order as crm_settle_one_time_receipt.
  PERFORM pg_advisory_xact_lock(hashtextextended('purchase_receipt:bepaid::'||uid,0));
  SELECT * INTO o FROM public.orders_v2 WHERE id=p_order_id FOR UPDATE;
  SELECT * INTO s FROM public.subscriptions_v2 WHERE id=p_subscription_id FOR UPDATE;
  IF o.id IS NULL OR s.id IS NULL OR s.order_id IS DISTINCT FROM o.id
    OR s.user_id IS DISTINCT FROM o.user_id OR s.profile_id IS DISTINCT FROM o.profile_id
    OR s.product_id IS DISTINCT FROM o.product_id OR s.tariff_id IS DISTINCT FROM o.tariff_id
    OR o.user_id IS NULL OR o.profile_id IS NULL
    OR s.status::text NOT IN ('pending','past_due','active','trial')
    OR coalesce(o.is_deleted,false) OR o.meta->>'do_not_grant_access'='true'
    OR o.meta->>'refund_candidate'='true' OR o.meta ? 'installment' OR o.meta ? 'zg27_installment'
    OR to_jsonb(o)->>'payment_plan_id' IS NOT NULL
    OR coalesce((to_jsonb(o)->>'installment_count')::integer,1)>1 OR o.meta->>'flow'='rr_installment'
    OR (p_payment->>'amount')::numeric IS DISTINCT FROM o.final_price
    OR upper(p_payment->>'currency') IS DISTINCT FROM upper(o.currency) THEN
    RAISE EXCEPTION 'initial_receipt_identity_or_money_mismatch';
  END IF;
  PERFORM id FROM public.provider_subscriptions WHERE provider='bepaid'
    AND subscription_v2_id=s.id ORDER BY id FOR UPDATE;
  SELECT count(*) INTO links FROM public.provider_subscriptions WHERE provider='bepaid'
    AND subscription_v2_id=s.id;
  IF links<>1 OR NOT EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid'
      AND subscription_v2_id=s.id AND order_id=o.id AND user_id=o.user_id
      AND state IN ('pending','active') AND meta->>'tracking_id'=tracking) THEN
    RAISE EXCEPTION 'initial_receipt_provider_link_mismatch';
  END IF;
  IF p_payment->>'paid_at' IS NULL OR (p_payment->>'amount')::numeric<=0
    OR coalesce(p_payment->>'transaction_type','payment') NOT IN ('payment','capture','sale') THEN
    RAISE EXCEPTION 'initial_receipt_invalid';
  END IF;
  SELECT * INTO receipt FROM public.payments_v2
    WHERE provider='bepaid' AND provider_payment_id=uid FOR UPDATE;
  IF o.status::text='paid' AND receipt.id IS NOT NULL AND receipt.order_id=o.id AND receipt.status::text='succeeded'
    AND receipt.amount=o.final_price AND upper(receipt.currency)=upper(o.currency)
    AND receipt.user_id=o.user_id AND receipt.profile_id=o.profile_id
    AND NOT coalesce(receipt.is_deleted,false) AND coalesce(receipt.refunded_amount,0)=0 THEN
    RETURN jsonb_build_object('order_id',o.id,'payment_id',receipt.id,'reused',true);
  END IF;
  -- A paid manual receipt must not be duplicated or become a new purchase.
  IF o.status::text NOT IN ('pending','processing') OR coalesce(o.paid_amount,0)<>0
    OR EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=o.id
      AND NOT coalesce(is_deleted,false) AND (amount<>0 OR coalesce(refunded_amount,0)<>0)
      AND status::text IN ('succeeded','refunded','partially_refunded')) THEN
    RAISE EXCEPTION 'initial_receipt_order_already_paid';
  END IF;
  IF receipt.id IS NOT NULL THEN
    -- Statement import may have persisted the same UID without an order.
    IF receipt.order_id IS NOT NULL OR receipt.status::text<>'succeeded'
      OR receipt.amount IS DISTINCT FROM o.final_price
      OR upper(receipt.currency) IS DISTINCT FROM upper(o.currency)
      OR (receipt.user_id IS NOT NULL AND receipt.user_id<>o.user_id)
      OR (receipt.profile_id IS NOT NULL AND receipt.profile_id<>o.profile_id)
      OR coalesce(receipt.is_deleted,false) THEN
      RAISE EXCEPTION 'initial_receipt_uid_conflict';
    END IF;
    UPDATE public.payments_v2 SET order_id=o.id,user_id=o.user_id,profile_id=o.profile_id,
      meta=coalesce(meta,'{}'::jsonb)||coalesce(p_payment->'meta','{}'::jsonb),origin='statement_sync'
      WHERE id=receipt.id;
    UPDATE public.orders_v2 SET provider='bepaid',provider_payment_id=uid WHERE id=o.id;
    PERFORM public.crm_refresh_paid_purchase(o.id);
    result:=jsonb_build_object('order_id',o.id,'payment_id',receipt.id,'reused',false);
  ELSE
    result:=public.crm_settle_one_time_receipt(o.id,p_payment);
  END IF;
  INSERT INTO public.audit_logs(actor_type,action,entity_type,entity_id,meta)
    VALUES('system','bepaid.initial_tracking_receipt.settled','orders_v2',o.id::text,
      jsonb_build_object('uid',uid,'subscription_id',s.id,'tracking_id',tracking));
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.settle_bepaid_initial_tracking_receipt_v1(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.settle_bepaid_initial_tracking_receipt_v1(uuid,uuid,jsonb) TO service_role;
