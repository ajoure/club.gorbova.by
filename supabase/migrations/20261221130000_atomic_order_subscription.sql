-- Additive, no existing data changes. Rollback: deploy previous GAFO first,
-- then DROP FUNCTION public.create_or_reuse_order_subscription(jsonb).
CREATE FUNCTION public.create_or_reuse_order_subscription(_candidate jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  o public.orders_v2%ROWTYPE;
  candidate public.subscriptions_v2%ROWTYPE;
  existing public.subscriptions_v2%ROWTYPE;
  new_id uuid;
BEGIN
  PERFORM set_config('lock_timeout','5s',true);
  candidate := jsonb_populate_record(NULL::public.subscriptions_v2, _candidate);
  SELECT * INTO o FROM public.orders_v2 WHERE id = candidate.order_id FOR NO KEY UPDATE;
  IF NOT FOUND OR o.user_id IS DISTINCT FROM candidate.user_id
    OR o.product_id IS DISTINCT FROM candidate.product_id
    OR o.tariff_id IS DISTINCT FROM candidate.tariff_id
    OR o.profile_id IS DISTINCT FROM candidate.profile_id THEN
    RAISE EXCEPTION 'order_subscription_identity_mismatch';
  END IF;
  IF candidate.meta->>'granted_by' IS DISTINCT FROM 'grant-access-for-order'
    OR candidate.meta->>'initial_order_id' IS DISTINCT FROM o.id::text THEN
    RAISE EXCEPTION 'order_subscription_lineage_invalid';
  END IF;
  -- The order lock spans the check and INSERT in one transaction.
  -- Do not pick a winner from pre-existing ambiguous or manually edited rows.
  IF EXISTS (SELECT 1 FROM public.subscriptions_v2 WHERE order_id=o.id) THEN
    IF (SELECT count(*) FROM public.subscriptions_v2 WHERE order_id=o.id) <> 1 THEN
      RAISE EXCEPTION 'order_subscription_ambiguous';
    END IF;
    SELECT * INTO existing FROM public.subscriptions_v2 WHERE order_id=o.id;
    IF existing.profile_id IS DISTINCT FROM o.profile_id
      OR existing.user_id IS DISTINCT FROM o.user_id
      OR existing.product_id IS DISTINCT FROM o.product_id
      OR existing.tariff_id IS DISTINCT FROM o.tariff_id
      OR existing.status::text <> 'active'
      OR existing.access_start_at IS DISTINCT FROM candidate.access_start_at
      OR existing.access_end_at IS DISTINCT FROM candidate.access_end_at
      OR existing.meta ? 'manual_access_edit_last_at'
      OR existing.meta ? 'manual_access_edit_last_order_id'
      OR existing.meta->>'granted_by' IS DISTINCT FROM 'grant-access-for-order'
      OR existing.meta->>'initial_order_id' IS DISTINCT FROM o.id::text THEN
      RAISE EXCEPTION 'order_subscription_reuse_not_proven';
    END IF;
    RETURN jsonb_build_object('id',existing.id,'reused',true);
  END IF;
  INSERT INTO public.subscriptions_v2(user_id,profile_id,order_id,product_id,tariff_id,status,
    access_start_at,access_end_at,next_charge_at,payment_method_id,auto_renew,meta)
  VALUES(candidate.user_id,candidate.profile_id,candidate.order_id,candidate.product_id,candidate.tariff_id,
    candidate.status,candidate.access_start_at,candidate.access_end_at,candidate.next_charge_at,
    candidate.payment_method_id,candidate.auto_renew,candidate.meta) RETURNING id INTO new_id;
  RETURN jsonb_build_object('id',new_id,'reused',false);
END;
$$;
REVOKE ALL ON FUNCTION public.create_or_reuse_order_subscription(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_or_reuse_order_subscription(jsonb) TO service_role;
