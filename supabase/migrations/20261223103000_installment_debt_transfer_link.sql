-- Additive only. Rollback: DROP FUNCTION public.create_installment_debt_transfer_link_v1(uuid,uuid,uuid,bigint,integer,uuid,text,text,boolean);
CREATE FUNCTION public.create_installment_debt_transfer_link_v1(
  p_actor_id uuid, p_order_id uuid, p_user_id uuid, p_total_minor bigint,
  p_count integer, p_request_id uuid, p_token text, p_reason text,
  p_double_charge_ack boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=public,pg_temp SET lock_timeout='3s' SET statement_timeout='15s'
AS $$
DECLARE
  o public.orders_v2%ROWTYPE;
  existing public.payment_links%ROWTYPE;
  saved public.payment_links%ROWTYPE;
  paid numeric; remaining bigint; fingerprint text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'debt_transfer_service_only'; END IF;
  IF p_actor_id IS NULL OR public.has_admin_section_access(p_actor_id,'payments','edit') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'debt_transfer_forbidden'; END IF;
  IF p_request_id IS NULL OR p_user_id IS NULL OR p_token IS NULL OR p_token !~ '^[a-f0-9]{48}$'
    OR p_count IS NULL OR p_count NOT BETWEEN 2 AND 60 OR p_total_minor IS NULL
    OR p_total_minor < p_count::bigint*100 OR p_total_minor % p_count <> 0
    OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 1000
    OR p_double_charge_ack IS DISTINCT FROM true THEN RAISE EXCEPTION 'debt_transfer_invalid_request'; END IF;
  SELECT * INTO o FROM public.orders_v2 WHERE id=p_order_id FOR UPDATE;
  IF NOT FOUND OR o.user_id IS DISTINCT FROM p_user_id OR o.status::text IS DISTINCT FROM 'partial'
    OR o.currency IS DISTINCT FROM 'BYN' OR coalesce(o.is_deleted,false) OR o.product_id IS NULL OR o.tariff_id IS NULL
    OR coalesce(o.meta->>'manual_review','false')='true' THEN RAISE EXCEPTION 'debt_transfer_source_mismatch'; END IF;
  PERFORM id FROM public.installment_payments WHERE order_id=o.id ORDER BY id FOR UPDATE;
  IF NOT EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=o.id)
    OR EXISTS(SELECT 1 FROM public.installment_payments WHERE order_id=o.id AND
      (user_id IS DISTINCT FROM o.user_id OR currency IS DISTINCT FROM 'BYN' OR status::text='processing')) THEN
    RAISE EXCEPTION 'debt_transfer_schedule_requires_review'; END IF;
  PERFORM id FROM public.payments_v2 WHERE order_id=o.id ORDER BY id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=o.id AND NOT coalesce(is_deleted,false) AND
    (status::text IN ('refunded','partially_refunded','processing') OR coalesce(refunded_amount,0)<>0 OR
      (status::text='succeeded' AND (user_id IS DISTINCT FROM o.user_id OR currency IS DISTINCT FROM 'BYN')))) THEN
    RAISE EXCEPTION 'debt_transfer_money_requires_review'; END IF;
  IF EXISTS(SELECT 1 FROM public.payments_v2 WHERE order_id=o.id AND NOT coalesce(is_deleted,false)
    AND status::text='succeeded' AND provider_payment_id IS NOT NULL GROUP BY provider,provider_payment_id
    HAVING min(amount)<>max(amount)) THEN RAISE EXCEPTION 'debt_transfer_duplicate_conflict'; END IF;
  SELECT coalesce(sum(amount),0) INTO paid FROM (
    SELECT DISTINCT ON(provider,coalesce(provider_payment_id,id::text)) amount
    FROM public.payments_v2 WHERE order_id=o.id AND NOT coalesce(is_deleted,false) AND status::text='succeeded'
    ORDER BY provider,coalesce(provider_payment_id,id::text),id
  ) receipts;
  IF paid<=0 OR paid IS DISTINCT FROM o.paid_amount OR paid>=o.final_price
    OR o.final_price*100<>round(o.final_price*100) THEN RAISE EXCEPTION 'debt_transfer_balance_requires_review'; END IF;
  remaining := round((o.final_price-paid)*100)::bigint;
  -- Equal kopeck charges; only the minimal upward split may exceed the debt.
  IF p_total_minor>remaining+p_count-1 THEN RAISE EXCEPTION 'debt_transfer_above_remaining'; END IF;
  fingerprint := md5(jsonb_build_object('order_id',o.id,'updated_at',o.updated_at,
    'paid_minor',round(paid*100),'remaining_minor',remaining)::text);
  SELECT * INTO existing FROM public.payment_links WHERE meta->'debt_transfer'->>'source_order_id'=o.id::text
    AND meta->'debt_transfer'->>'request_id'=p_request_id::text ORDER BY created_at LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF existing.user_id IS DISTINCT FROM o.user_id OR existing.status<>'active'
      OR existing.meta->'debt_transfer'->>'fingerprint' IS DISTINCT FROM fingerprint
      OR (existing.meta->'debt_transfer'->>'total_minor')::bigint IS DISTINCT FROM p_total_minor
      OR (existing.meta->'debt_transfer'->>'count')::integer IS DISTINCT FROM p_count THEN
      RAISE EXCEPTION 'debt_transfer_request_conflict'; END IF;
    RETURN jsonb_build_object('payment_link_id',existing.id,'public_url',existing.public_url,'reused',true);
  END IF;
  IF EXISTS(SELECT 1 FROM public.payment_links WHERE user_id=o.user_id AND status='active'
    AND (expires_at IS NULL OR expires_at>now()) AND (
      meta->'debt_transfer'->>'source_order_id'=o.id::text OR meta->'repayment'->>'original_order_id'=o.id::text)) THEN
    RAISE EXCEPTION 'debt_transfer_active_link_exists'; END IF;
  INSERT INTO public.payment_links(user_id,product_id,tariff_id,amount,currency,payment_type,provider,provider_mode,
    status,url_token,public_url,max_uses,expires_at,created_by,responsible_user_id,description,meta)
  VALUES(o.user_id,o.product_id,o.tariff_id,p_total_minor/p_count,'BYN','subscription','bepaid','fixed',
    'active',p_token,'https://gorbova.by/pay/'||p_token,1,now()+interval '7 days',p_actor_id,o.responsible_user_id,
    'Оплата остатка рассрочки отдельной сделкой',jsonb_build_object('auth_policy','required',
      'allowed_payment_providers',jsonb_build_array('bepaid'),'debt_transfer',jsonb_build_object(
        'version',1,'source_order_id',o.id,'request_id',p_request_id,'source_user_id',o.user_id,
        'source_updated_at',o.updated_at,'remaining_minor',remaining,'total_minor',p_total_minor,
        'count',p_count,'per_payment_minor',p_total_minor/p_count,'interval_days',30,
        'rounding_minor',greatest(0,p_total_minor-remaining),'fingerprint',fingerprint,
        'reason',btrim(p_reason),'old_schedule_unchanged',true,'double_charge_ack',true,'checkout_state','draft')))
  RETURNING * INTO saved;
  INSERT INTO public.audit_logs(actor_type,actor_user_id,action,target_user_id,meta)
  VALUES('admin',p_actor_id,'installment.debt_transfer_link_created',o.user_id,jsonb_build_object(
    'source_order_id',o.id,'payment_link_id',saved.id,'request_id',p_request_id,
    'remaining_minor',remaining,'total_minor',p_total_minor,'count',p_count,
    'old_schedule_unchanged',true,'double_charge_risk',true,'provider_calls',0));
  RETURN jsonb_build_object('payment_link_id',saved.id,'public_url',saved.public_url,'reused',false);
END $$;
REVOKE ALL ON FUNCTION public.create_installment_debt_transfer_link_v1(uuid,uuid,uuid,bigint,integer,uuid,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_installment_debt_transfer_link_v1(uuid,uuid,uuid,bigint,integer,uuid,text,text,boolean) TO service_role;
