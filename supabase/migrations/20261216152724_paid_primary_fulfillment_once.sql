DO $scheduled_status$
DECLARE existing_definition text;
BEGIN
 SELECT pg_get_constraintdef(oid) INTO STRICT existing_definition FROM pg_constraint WHERE conrelid='public.scheduled_product_access'::regclass AND conname='scheduled_product_access_status_check';
 IF regexp_replace(replace(existing_definition,'::text',''),'[\s()]','','g') <> 'CHECKstatus=ANYARRAY[''scheduled'',''activating'',''activated'',''cancelled'',''failed'']'
 THEN RAISE EXCEPTION 'paid_fulfillment_scheduled_constraint_drift'; END IF;
 ALTER TABLE public.scheduled_product_access DROP CONSTRAINT scheduled_product_access_status_check;
 ALTER TABLE public.scheduled_product_access ADD CONSTRAINT scheduled_product_access_status_check CHECK(status IN('scheduled','activating','activated','cancelled','failed','manual_review'));
END $scheduled_status$;

-- No historical backfill or external calls. Only service-role fulfillment state.
CREATE TABLE public.paid_primary_fulfillments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES public.orders_v2(id),
 product_id uuid NOT NULL REFERENCES public.products_v2(id), receipt_id uuid NOT NULL REFERENCES public.payments_v2(id),
 user_id uuid NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(order_id,product_id)
);
CREATE TABLE public.paid_fulfillment_intents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), fulfillment_id uuid NOT NULL REFERENCES public.paid_primary_fulfillments(id),
 stage text NOT NULL CHECK(stage IN ('telegram','getcourse','secondary','documents','notification')),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','completed','rejected','unknown')),
 payload jsonb NOT NULL, claim_token uuid, outcome_code text,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),next_attempt_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(fulfillment_id,stage)
);
CREATE INDEX paid_fulfillment_intents_ready_idx ON public.paid_fulfillment_intents(next_attempt_at,created_at) WHERE state IN('pending','rejected') AND attempts<8;
ALTER TABLE public.paid_primary_fulfillments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paid_fulfillment_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.paid_primary_fulfillments,public.paid_fulfillment_intents FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.paid_primary_fulfillments,public.paid_fulfillment_intents TO service_role;

CREATE FUNCTION public.list_due_paid_fulfillment_operations(p_include_getcourse boolean DEFAULT false)
RETURNS TABLE(fulfillment_id uuid) LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'paid_fulfillment_forbidden'; END IF;
 RETURN QUERY SELECT i.fulfillment_id FROM public.paid_fulfillment_intents i
 JOIN public.paid_primary_fulfillments f ON f.id=i.fulfillment_id JOIN public.orders_v2 o ON o.id=f.order_id
 WHERE i.state IN('pending','rejected') AND i.attempts<8 AND i.next_attempt_at<=now()
  AND(i.stage NOT IN('documents','notification') OR o.status::text='paid')
  AND(i.stage<>'getcourse' OR coalesce(p_include_getcourse,false))
 GROUP BY i.fulfillment_id ORDER BY min(i.created_at),i.fulfillment_id LIMIT 20;
END $$;
REVOKE ALL ON FUNCTION public.list_due_paid_fulfillment_operations(boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.list_due_paid_fulfillment_operations(boolean) TO service_role;

CREATE FUNCTION public.claim_paid_fulfillment_intent(p_intent_id uuid,p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE v public.paid_fulfillment_intents%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR p_token IS NULL THEN RAISE EXCEPTION 'paid_fulfillment_forbidden'; END IF;
 UPDATE public.paid_fulfillment_intents AS i SET state='processing',claim_token=p_token,attempts=i.attempts+1,updated_at=now()
 WHERE i.id=p_intent_id AND i.state IN('pending','rejected') AND i.attempts<8 AND i.next_attempt_at<=now()
 AND(i.stage NOT IN('documents','notification') OR EXISTS(SELECT 1 FROM public.paid_primary_fulfillments f JOIN public.orders_v2 o ON o.id=f.order_id WHERE f.id=i.fulfillment_id AND o.status::text='paid')) RETURNING i.* INTO v;
 IF v.id IS NULL THEN RETURN jsonb_build_object('claimed',false); END IF;
 RETURN jsonb_build_object('claimed',true,'id',v.id,'stage',v.stage,'payload',v.payload,'claim_token',v.claim_token);
END $$;
CREATE FUNCTION public.finish_paid_fulfillment_intent(p_intent_id uuid,p_token uuid,p_outcome text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'paid_fulfillment_forbidden'; END IF;
 IF p_outcome NOT IN ('completed','rejected','unknown') THEN RAISE EXCEPTION 'paid_fulfillment_outcome_invalid'; END IF;
 UPDATE public.paid_fulfillment_intents SET state=p_outcome,next_attempt_at=CASE WHEN p_outcome='rejected' THEN now()+interval '15 minutes' ELSE next_attempt_at END,updated_at=now()
 WHERE id=p_intent_id AND state='processing' AND claim_token=p_token;
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.claim_paid_fulfillment_intent(uuid,uuid),public.finish_paid_fulfillment_intent(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_paid_fulfillment_intent(uuid,uuid),public.finish_paid_fulfillment_intent(uuid,uuid,text) TO service_role;
CREATE FUNCTION public.commit_paid_primary_fulfillment(p_order_id uuid,p_receipt_id uuid,p_product_id uuid,p_expected jsonb,p_plan jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE
 finite_receipt_set boolean:=false;
 internal_installment boolean:=false; installment_n numeric; installment_per numeric;
 missing_stages jsonb; legacy_evidence boolean; repair_proven boolean;
 old_tar public.tariffs%ROWTYPE; remaining_days int; bonus_days int;
 tar public.tariffs%ROWTYPE; clock_policy jsonb; policy_end timestamptz; policy_date date; policy_months int; policy_days int;
 is_addon boolean:=false; parent_order public.orders_v2%ROWTYPE; base_ent public.entitlements%ROWTYPE; addon_item uuid;
 o public.orders_v2%ROWTYPE; pay public.payments_v2%ROWTYPE; prod public.products_v2%ROWTYPE;
 ent public.entitlements%ROWTYPE; sub public.subscriptions_v2%ROWTYPE; sr public.subscriptions_v2%ROWTYPE;
 prior public.paid_primary_fulfillments%ROWTYPE; cleanup public.subscriptions_v2%ROWTYPE; collision public.entitlements%ROWTYPE;
 e jsonb; s jsonb; item jsonb; key text; fid uuid; v_result jsonb; start_at timestamptz; end_at timestamptz;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'paid_fulfillment_forbidden'; END IF;
 SELECT * INTO STRICT pay FROM public.payments_v2 WHERE id=p_receipt_id FOR UPDATE;
 SELECT * INTO STRICT o FROM public.orders_v2 WHERE id=p_order_id FOR UPDATE;
 SELECT * INTO STRICT prod FROM public.products_v2 WHERE id=p_product_id FOR SHARE;
 SELECT * INTO STRICT tar FROM public.tariffs WHERE id=o.tariff_id FOR SHARE;
 is_addon:=(prod.code LIKE 'cb_module_%' OR prod.code='prd_08a84b2b7223') AND coalesce(o.meta->>'group_child_order','')='true';
 IF is_addon THEN
  SELECT * INTO parent_order FROM public.orders_v2 WHERE id=nullif(o.meta->>'group_primary_order_id','')::uuid FOR SHARE;
  is_addon:=parent_order.product_id='3e43fb28-8322-41bc-bfee-714731bdc630'::uuid;
 END IF;

 IF pay.provider IS NULL OR pay.provider NOT IN ('bepaid','stripe') OR pay.status IS NULL OR pay.status::text NOT IN('succeeded','partially_refunded') OR pay.amount IS NULL OR pay.amount<=0 OR (coalesce(pay.refunded_amount,0)<>0 AND NOT coalesce(is_addon,false)) OR pay.amount<=coalesce(pay.refunded_amount,0)
  OR coalesce(pay.is_deleted,false) OR coalesce((to_jsonb(o)->>'is_deleted')::boolean,false) OR pay.paid_at IS NULL OR pay.user_id IS DISTINCT FROM o.user_id OR o.user_id IS NULL
  OR upper(pay.currency) IS DISTINCT FROM upper(o.currency) OR o.status IS NULL OR o.status::text NOT IN('paid','partial')
  OR o.product_id IS DISTINCT FROM p_product_id OR tar.product_id IS DISTINCT FROM p_product_id OR nullif(pay.provider_payment_id,'') IS NULL
 THEN RAISE EXCEPTION 'paid_fulfillment_receipt_invalid'; END IF;
 IF coalesce(to_jsonb(pay)->>'transaction_type','payment') NOT IN('payment','sale','capture','Платеж')
  OR coalesce(to_jsonb(pay)->>'payment_classification',to_jsonb(pay)#>>'{meta,payment_classification}','') IN('card_verification','fee','external','refund')
  OR to_jsonb(pay)#>>'{provider_response,status}'='authorized'
 THEN RAISE EXCEPTION 'paid_fulfillment_receipt_invalid'; END IF;
 IF pay.order_id IS DISTINCT FROM o.id AND NOT EXISTS(SELECT 1 FROM public.order_group_items gi JOIN public.order_groups g ON g.id=gi.order_group_id
  WHERE gi.order_id=o.id AND gi.product_id=p_product_id AND g.primary_order_id=pay.order_id AND g.status IN('paid','partial_refund') AND g.user_id=o.user_id)
 THEN RAISE EXCEPTION 'paid_fulfillment_receipt_lineage'; END IF;
 SELECT * INTO STRICT prod FROM public.products_v2 WHERE id=p_product_id FOR SHARE;
 SELECT * INTO STRICT tar FROM public.tariffs WHERE id=o.tariff_id FOR SHARE;
 PERFORM pg_advisory_xact_lock(hashtextextended('paid-primary:'||o.user_id::text||':'||p_product_id::text,0));
 IF coalesce(is_addon,false) THEN
  IF o.status::text<>'paid' OR coalesce((to_jsonb(o)->>'is_deleted')::boolean,false) OR coalesce((to_jsonb(parent_order)->>'is_deleted')::boolean,false)
   OR coalesce((to_jsonb(o)->>'final_price')::numeric,0)<=0 OR coalesce((to_jsonb(o)->>'paid_amount')::numeric,0)<=0
   OR parent_order.user_id IS DISTINCT FROM o.user_id OR parent_order.status::text NOT IN('paid','partial_refund')
   OR pay.order_id IS DISTINCT FROM parent_order.id OR pay.id IS DISTINCT FROM nullif(o.meta->>'group_payment_id','')::uuid
  THEN RAISE EXCEPTION 'paid_fulfillment_addon_order_invalid'; END IF;
  SELECT gi.id INTO STRICT addon_item FROM public.order_group_items gi JOIN public.order_groups g ON g.id=gi.order_group_id
   WHERE gi.order_id=o.id AND gi.product_id=p_product_id AND gi.role='addon' AND g.id=nullif(o.meta->>'order_group_id','')::uuid
    AND g.primary_order_id=parent_order.id AND g.user_id=o.user_id AND g.status IN('paid','partial_refund');
  IF EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.order_id=parent_order.id AND
    (p.status::text='refunded' OR (p.amount>0 AND coalesce(p.refunded_amount,0)>=p.amount)))
   OR EXISTS(SELECT 1 FROM public.payment_refund_requests r WHERE r.order_group_item_id=addon_item AND r.state<>'failed' AND r.access_action IN('revoke','reduce'))
   OR EXISTS(SELECT 1 FROM public.composable_refund_intents r WHERE r.order_group_item_id=addon_item AND r.status NOT IN('failed','cancelled') AND r.access_action IN('revoke','reduce'))
  THEN RAISE EXCEPTION 'paid_fulfillment_addon_refund_override'; END IF;
  SELECT * INTO STRICT base_ent FROM public.entitlements WHERE order_id=parent_order.id AND user_id=o.user_id AND product_id=parent_order.product_id FOR SHARE;
  IF base_ent.status<>'active' OR base_ent.expires_at IS NULL OR base_ent.expires_at<=now() THEN RAISE EXCEPTION 'paid_fulfillment_addon_base_missing'; END IF;
 END IF;
 finite_receipt_set:=coalesce(((o.meta->>'installment_count')::numeric::text NOT IN('NaN','Infinity','-Infinity') AND (o.meta->>'installment_per_payment_amount_byn')::numeric::text NOT IN('NaN','Infinity','-Infinity') AND coalesce((o.meta->>'installment_count')::numeric,0)>=2
   AND (o.meta->>'installment_count')::numeric=trunc((o.meta->>'installment_count')::numeric)
   AND coalesce((o.meta->>'installment_per_payment_amount_byn')::numeric,0)>0
   AND coalesce((o.meta#>>'{installment,interval_days}')::numeric,30)>0
   AND coalesce((o.meta#>>'{installment,first_payment_delay_days}')::numeric,0)>=0
   AND(SELECT count(*) FROM public.payments_v2 p WHERE p.order_id=o.id AND p.status::text IN('succeeded','partially_refunded') AND NOT coalesce(p.is_deleted,false) AND p.amount>coalesce(p.refunded_amount,0))<=(o.meta->>'installment_count')::numeric),false);
 SELECT * INTO prior FROM public.paid_primary_fulfillments WHERE order_id=o.id AND product_id=p_product_id;
 IF FOUND THEN
  IF prior.receipt_id<>pay.id AND NOT finite_receipt_set THEN
   UPDATE public.paid_primary_fulfillments SET result=result||jsonb_build_object('receipt_review',jsonb_build_object('reason','receipt_identity_mismatch','receipt_id',pay.id)) WHERE id=prior.id;
   RETURN prior.result||jsonb_build_object('kind','manual_review','reason','receipt_identity_mismatch','operation_id',prior.id,'intents','[]'::jsonb);
  END IF;
  IF prior.result->>'kind'='manual_review' THEN RETURN prior.result||jsonb_build_object('operation_id',prior.id); END IF;
  IF jsonb_typeof(p_plan->'effects') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'paid_fulfillment_plan_invalid'; END IF;
  SELECT coalesce(jsonb_agg(x->>'stage'),'[]'::jsonb) INTO missing_stages FROM jsonb_array_elements(p_plan->'effects') x
   WHERE NOT EXISTS(SELECT 1 FROM public.paid_fulfillment_intents i WHERE i.fulfillment_id=prior.id AND i.stage=x->>'stage'
    AND NOT(x->>'stage'='telegram' AND coalesce((x#>>'{payload,notify_customer}')::boolean,true)
     AND NOT coalesce((i.payload->>'notify_customer')::boolean,true)));
  IF jsonb_array_length(missing_stages)>0 THEN
   UPDATE public.paid_primary_fulfillments SET result=result||jsonb_build_object('projection_review',jsonb_build_object('reason','missing_projection','stages',missing_stages)) WHERE id=prior.id;
   RETURN prior.result||jsonb_build_object('kind','manual_review','reason','missing_projection','operation_id',prior.id,'intents','[]'::jsonb);
  END IF;
  RETURN prior.result||jsonb_build_object('kind','replay','operation_id',prior.id);
 END IF;
 IF NOT finite_receipt_set AND(SELECT count(*) FROM public.payments_v2 p WHERE p.order_id=o.id AND p.status::text IN('succeeded','partially_refunded') AND NOT coalesce(p.is_deleted,false) AND p.amount>coalesce(p.refunded_amount,0))>1 THEN
  v_result:=jsonb_build_object('kind','manual_review','reason','receipt_identity_mismatch','entitlement_id',null,'subscription_id',null,'access_end_at',null,'intents','[]'::jsonb);
  INSERT INTO public.paid_primary_fulfillments(order_id,product_id,receipt_id,user_id,result)VALUES(o.id,p_product_id,pay.id,o.user_id,v_result)RETURNING id INTO fid;
  RETURN v_result||jsonb_build_object('operation_id',fid);
 END IF;
 PERFORM 1 FROM public.entitlements WHERE user_id=o.user_id AND (product_id=p_product_id OR order_id=o.id OR (product_id IS NULL AND product_code=prod.code)) ORDER BY id FOR UPDATE;
 PERFORM 1 FROM public.subscriptions_v2 WHERE user_id=o.user_id AND product_id=p_product_id ORDER BY id FOR UPDATE;
 IF (SELECT count(*) FROM public.entitlements WHERE user_id=o.user_id AND product_id=p_product_id)>1
 THEN RAISE EXCEPTION 'paid_fulfillment_target_ambiguous'; END IF;
 SELECT * INTO ent FROM public.entitlements WHERE user_id=o.user_id AND product_id=p_product_id;
 IF ent.id IS NULL THEN
  IF (SELECT count(*) FROM public.entitlements WHERE user_id=o.user_id AND product_id IS NULL AND product_code=prod.code)>1
  THEN RAISE EXCEPTION 'paid_fulfillment_target_ambiguous'; END IF;
  SELECT * INTO ent FROM public.entitlements WHERE user_id=o.user_id AND product_id IS NULL AND product_code=prod.code;
 END IF;
 SELECT * INTO collision FROM public.entitlements WHERE order_id=o.id AND id IS DISTINCT FROM ent.id;
 IF collision.id IS NOT NULL AND (collision.user_id<>o.user_id OR to_jsonb(collision) IS DISTINCT FROM p_expected->'collision_entitlement')
 THEN RAISE EXCEPTION 'paid_fulfillment_order_collision'; END IF;

 SELECT * INTO sub FROM public.subscriptions_v2 WHERE id=nullif(p_expected#>>'{subscription,id}','')::uuid;
 IF coalesce(is_addon,false) AND (ent.status='revoked' OR ent.meta->>'manual_access_edit_last_at' IS NOT NULL) THEN RAISE EXCEPTION 'paid_fulfillment_addon_existing_override'; END IF;
 IF to_jsonb(o) IS DISTINCT FROM p_expected->'order' OR to_jsonb(pay) IS DISTINCT FROM p_expected->'receipt'
  OR (CASE WHEN ent.id IS NULL THEN 'null'::jsonb ELSE to_jsonb(ent) END) IS DISTINCT FROM p_expected->'entitlement'
  OR (CASE WHEN sub.id IS NULL THEN 'null'::jsonb ELSE to_jsonb(sub) END) IS DISTINCT FROM p_expected->'subscription'
 THEN RAISE EXCEPTION 'paid_fulfillment_snapshot_conflict'; END IF;
 IF sub.id IS NOT NULL AND (sub.user_id<>o.user_id OR sub.product_id<>p_product_id) THEN RAISE EXCEPTION 'paid_fulfillment_target_invalid'; END IF;
 IF (ent.meta->>'manual_access_edit_last_at' IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.orders_v2 old_order WHERE old_order.id::text=ent.meta->>'manual_access_edit_last_order_id' AND old_order.id<>o.id AND old_order.user_id=o.user_id AND old_order.product_id=p_product_id))
  OR(sub.meta->>'manual_access_edit_last_at' IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.orders_v2 old_order WHERE old_order.id::text=sub.meta->>'manual_access_edit_last_order_id' AND old_order.id<>o.id AND old_order.user_id=o.user_id AND old_order.product_id=p_product_id)) THEN
  v_result:=jsonb_build_object('kind','manual_review','reason','legacy_window_unproven','manual_override_preserved',true,'entitlement_id',ent.id,'subscription_id',sub.id,'access_end_at',ent.expires_at,'intents','[]'::jsonb);
  INSERT INTO public.paid_primary_fulfillments(order_id,product_id,receipt_id,user_id,result)VALUES(o.id,p_product_id,pay.id,o.user_id,v_result)RETURNING id INTO fid;
  RETURN v_result||jsonb_build_object('operation_id',fid);
 END IF;
 FOR key IN SELECT jsonb_object_keys(p_plan) LOOP
  IF key<>ALL(ARRAY['window','entitlement','subscription','disable_auto_renew_ids','effects']) THEN RAISE EXCEPTION 'paid_fulfillment_plan_invalid'; END IF;
 END LOOP;
 IF NOT coalesce(p_plan ?& ARRAY['window','entitlement','subscription','disable_auto_renew_ids','effects'],false)
  OR jsonb_typeof(p_plan->'window') IS DISTINCT FROM 'object'
  OR jsonb_typeof(p_plan#>'{entitlement,record}') IS DISTINCT FROM 'object'
  OR jsonb_typeof(p_plan#>'{subscription,record}') IS DISTINCT FROM 'object'
  OR jsonb_typeof(p_plan->'disable_auto_renew_ids') IS DISTINCT FROM 'array'
  OR jsonb_typeof(p_plan->'effects') IS DISTINCT FROM 'array'
 THEN RAISE EXCEPTION 'paid_fulfillment_plan_invalid'; END IF;
 e:=p_plan#>'{entitlement,record}';s:=p_plan#>'{subscription,record}';
 FOR key IN SELECT jsonb_object_keys(e) LOOP
  IF key<>ALL(ARRAY['id','status','expires_at','product_code','meta']) THEN RAISE EXCEPTION 'paid_fulfillment_entitlement_fields'; END IF;
 END LOOP;
 FOR key IN SELECT jsonb_object_keys(coalesce(s,'{}'::jsonb)) LOOP
  IF key<>ALL(ARRAY['id','status','access_start_at','access_end_at','next_charge_at','payment_method_id','auto_renew','tariff_id','billing_type','meta']) THEN RAISE EXCEPTION 'paid_fulfillment_subscription_fields'; END IF;
 END LOOP;
 start_at:=(p_plan#>>'{window,start}')::timestamptz;end_at:=(p_plan#>>'{window,end}')::timestamptz;
 IF start_at IS NULL OR end_at IS NULL OR end_at<start_at OR e->>'status' IS DISTINCT FROM 'active' OR nullif(e->>'expires_at','') IS NULL OR (e->>'expires_at')::timestamptz<end_at
  OR (e ? 'product_code' AND e->>'product_code' IS DISTINCT FROM prod.code) OR (p_plan#>>'{entitlement,mode}') IS DISTINCT FROM (CASE WHEN ent.id IS NULL THEN 'insert' ELSE 'update' END)
  OR (ent.id IS NOT NULL AND nullif(e->>'id','')::uuid IS DISTINCT FROM ent.id)
 THEN RAISE EXCEPTION 'paid_fulfillment_window_invalid'; END IF;
 IF start_at IS DISTINCT FROM pay.paid_at AND (sub.id IS NULL OR start_at IS DISTINCT FROM sub.access_end_at)
  AND NOT coalesce(o.provider_payment_id=pay.provider_payment_id AND start_at=(o.meta->>'recovery_access_start_at')::timestamptz,false)
  AND NOT coalesce((to_jsonb(o)->>'is_trial')::boolean AND start_at=(to_jsonb(o)->>'trial_end_at')::timestamptz,false)
 THEN RAISE EXCEPTION 'paid_fulfillment_clock_invalid'; END IF;
 -- Resolve the end from locked persisted policy; an arbitrary range is not proof.
 clock_policy:=CASE WHEN o.purchase_snapshot ? 'course_access' THEN o.purchase_snapshot->'course_access' ELSE nullif(tar.meta->'course_access','null'::jsonb) END;
 IF o.purchase_snapshot ? 'course_access' AND clock_policy->>'kind' IS DISTINCT FROM 'fixed_exclusive_end'
 THEN RAISE EXCEPTION 'paid_fulfillment_course_policy_invalid'; END IF;
 IF clock_policy IS NOT NULL THEN
  IF jsonb_typeof(clock_policy) IS DISTINCT FROM 'object' OR clock_policy->>'timezone' IS DISTINCT FROM 'Europe/Minsk' THEN RAISE EXCEPTION 'paid_fulfillment_course_policy_invalid'; END IF;
  CASE clock_policy->>'kind'
   WHEN 'fixed_exclusive_end' THEN
    IF NOT coalesce((clock_policy->>'end_exclusive') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$',false) THEN RAISE EXCEPTION 'paid_fulfillment_course_policy_invalid'; END IF;
    policy_end:=(clock_policy->>'end_exclusive')::timestamptz;
    IF o.purchase_snapshot->>'planned_access_end_at' IS NOT NULL AND
     (o.purchase_snapshot->>'planned_access_end_at')::timestamptz IS DISTINCT FROM policy_end
    THEN RAISE EXCEPTION 'paid_fulfillment_course_policy_invalid'; END IF;
   WHEN 'course_end_calendar_months' THEN
    policy_months:=(clock_policy->>'months')::int;policy_date:=(clock_policy->>'end_date')::date;
    IF jsonb_typeof(clock_policy->'months') IS DISTINCT FROM 'number' OR NOT coalesce((clock_policy->>'end_date') ~ '^\d{4}-\d{2}-\d{2}$',false) OR policy_months IS NULL OR policy_months<0 OR policy_months>120 OR policy_date IS NULL THEN RAISE EXCEPTION 'paid_fulfillment_course_policy_invalid'; END IF;
    policy_end:=(((policy_date+make_interval(months=>policy_months))::date+1)::timestamp-interval '1 second') AT TIME ZONE 'Europe/Minsk';
   WHEN 'course_start_duration_days' THEN
    policy_days:=(clock_policy->>'days')::int;policy_date:=(clock_policy->>'start_date')::date;
    IF jsonb_typeof(clock_policy->'days') IS DISTINCT FROM 'number' OR NOT coalesce((clock_policy->>'start_date') ~ '^\d{4}-\d{2}-\d{2}$',false) OR policy_days IS NULL OR policy_days<1 OR policy_days>3660 OR policy_date IS NULL THEN RAISE EXCEPTION 'paid_fulfillment_course_policy_invalid'; END IF;
    policy_end:=((policy_date+policy_days)::timestamp-interval '1 second') AT TIME ZONE 'Europe/Minsk';
   ELSE RAISE EXCEPTION 'paid_fulfillment_course_policy_invalid';
  END CASE;
 ELSIF prod.meta->>'access_window_rule'='calendar_month' THEN
  policy_end:=(((start_at AT TIME ZONE 'UTC')::date+interval '1 month')::date+time '12:00') AT TIME ZONE 'UTC';
 ELSE
  policy_end:=start_at+make_interval(days=>coalesce(tar.access_days,30));
 END IF;
 IF o.provider_payment_id=pay.provider_payment_id AND o.meta->>'recovery_access_start_at' IS NOT NULL THEN
  IF start_at IS DISTINCT FROM (o.meta->>'recovery_access_start_at')::timestamptz OR o.meta->>'recovery_expected_end_at' IS NULL
  THEN RAISE EXCEPTION 'paid_fulfillment_recovery_clock_invalid'; END IF;
  policy_end:=(o.meta->>'recovery_expected_end_at')::timestamptz;
 END IF;
 IF p_plan#>>'{window,rule}'='three_ds_existing' THEN
  IF sub.id IS NULL OR sub.access_end_at IS NULL THEN RAISE EXCEPTION 'paid_fulfillment_existing_window_missing'; END IF;
  policy_end:=sub.access_end_at;
 ELSIF clock_policy IS NULL AND p_plan#>>'{window,rule}'='three_ds_proration' THEN
  IF sub.id IS NULL OR sub.tariff_id IS NOT DISTINCT FROM o.tariff_id OR start_at IS DISTINCT FROM pay.paid_at
  THEN RAISE EXCEPTION 'paid_fulfillment_proration_invalid'; END IF;
  SELECT * INTO STRICT old_tar FROM public.tariffs WHERE id=sub.tariff_id FOR SHARE;
  remaining_days:=greatest(0,ceil(extract(epoch FROM(sub.access_end_at-pay.paid_at))/86400));
  bonus_days:=CASE WHEN coalesce((to_jsonb(old_tar)->>'price_monthly')::numeric,0)=0 OR coalesce((to_jsonb(tar)->>'price_monthly')::numeric,0)=0 THEN 0
   ELSE round(remaining_days*(to_jsonb(old_tar)->>'price_monthly')::numeric/(to_jsonb(tar)->>'price_monthly')::numeric)::int END;
  policy_end:=pay.paid_at+make_interval(days=>coalesce(tar.access_days,0)+bonus_days);
 ELSIF clock_policy IS NULL AND p_plan#>>'{window,rule}'='three_ds_duration' THEN
  policy_end:=start_at+make_interval(days=>coalesce(tar.access_days,0));
 END IF;
 IF coalesce(is_addon,false) THEN policy_end:=greatest(policy_end,base_ent.expires_at); END IF;
 IF policy_end IS NULL OR policy_end IS DISTINCT FROM end_at THEN RAISE EXCEPTION 'paid_fulfillment_end_proof_invalid'; END IF;
 IF prod.id='e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid THEN
  IF o.tariff_id NOT IN('d0fce8c6-473a-49a1-978f-1069d0f012bc'::uuid,'08059eb1-748a-4ad6-8283-e6f1efa2f40f'::uuid)
   OR policy_end IS DISTINCT FROM '2027-04-30T21:00:00Z'::timestamptz OR now()>=policy_end
  THEN RAISE EXCEPTION 'paid_fulfillment_zg27_policy_invalid'; END IF;
  IF (e->>'expires_at')::timestamptz IS DISTINCT FROM policy_end THEN RAISE EXCEPTION 'paid_fulfillment_entitlement_end_invalid'; END IF;
 ELSIF (e->>'expires_at')::timestamptz IS DISTINCT FROM greatest(ent.expires_at,policy_end) THEN
  RAISE EXCEPTION 'paid_fulfillment_entitlement_end_invalid';
 END IF;
 installment_n:=coalesce(nullif(o.meta->>'installment_count','')::numeric,0);
 internal_installment:=prod.entitlement_mode='order_based_only' AND pay.provider='bepaid' AND installment_n>=2 AND installment_n=trunc(installment_n) AND installment_n::text NOT IN('NaN','Infinity','-Infinity');
 IF internal_installment THEN
  installment_per:=nullif(o.meta->>'installment_per_payment_amount_byn','')::numeric;
  IF installment_per IS NULL OR installment_per<=0 OR installment_per::text IN('NaN','Infinity','-Infinity')
   OR coalesce((o.meta#>>'{installment,interval_days}')::numeric,30)<=0
   OR coalesce((o.meta#>>'{installment,first_payment_delay_days}')::numeric,0)<0
   OR coalesce(o.meta#>>'{installment,interval_days}','30') IN('NaN','Infinity','-Infinity')
   OR coalesce(o.meta#>>'{installment,first_payment_delay_days}','0') IN('NaN','Infinity','-Infinity')
  THEN RAISE EXCEPTION 'paid_fulfillment_installment_proof_invalid'; END IF;
  IF sub.id IS NOT NULL AND (sub.order_id IS DISTINCT FROM o.id OR sub.billing_type IS DISTINCT FROM 'mit' OR sub.auto_renew IS DISTINCT FROM false
   OR sub.meta->>'model' IS DISTINCT FROM 'internal_installment' OR (sub.meta->>'installment_count')::numeric IS DISTINCT FROM installment_n)
  THEN RAISE EXCEPTION 'paid_fulfillment_installment_target_invalid'; END IF;
  IF sub.id IS NULL AND p_plan#>>'{subscription,mode}'<>'insert' THEN RAISE EXCEPTION 'paid_fulfillment_installment_target_invalid'; END IF;
  IF p_plan#>>'{subscription,mode}'='insert' AND
   (coalesce(s->>'billing_type','')<>'mit' OR (s->>'auto_renew')::boolean IS DISTINCT FROM false
    OR s#>>'{meta,source}' IS DISTINCT FROM 'bepaid_link_order_installment_fallback'
    OR s#>>'{meta,model}' IS DISTINCT FROM 'internal_installment' OR (s#>>'{meta,installment_count}')::numeric IS DISTINCT FROM installment_n
    OR EXISTS(SELECT 1 FROM public.subscriptions_v2 x WHERE x.user_id=o.user_id AND x.product_id=p_product_id
     AND(x.order_id=o.id OR coalesce(x.meta->'extended_by_orders','[]'::jsonb)?o.id::text)))
  THEN RAISE EXCEPTION 'paid_fulfillment_installment_target_invalid'; END IF;
 END IF;
 IF prod.entitlement_mode='order_based_only' AND NOT internal_installment AND p_plan#>>'{subscription,mode}'<>'none' THEN RAISE EXCEPTION 'paid_fulfillment_subscription_not_allowed'; END IF;
 IF coalesce(p_plan#>>'{subscription,mode}','') NOT IN('none','insert','update') THEN RAISE EXCEPTION 'paid_fulfillment_plan_invalid'; END IF;
 IF (ent.order_id=o.id OR EXISTS(SELECT 1 FROM public.access_grant_ledger l
   WHERE l.source_event_key='gafo:webhook:'||o.id::text AND l.order_id=o.id AND l.user_id=o.user_id
    AND l.target_type='product' AND l.target_key=o.user_id::text||':'||p_product_id::text AND l.status IN('granted','extended')))
  AND (NOT internal_installment OR sub.id IS NOT NULL)
  AND ent.status='active' AND ent.expires_at IS NOT NULL AND ent.expires_at>=policy_end AND
  (prod.entitlement_mode='order_based_only' OR EXISTS(SELECT 1 FROM public.subscriptions_v2 x WHERE x.user_id=o.user_id AND x.product_id=p_product_id
   AND x.access_end_at>=policy_end AND (x.order_id=o.id OR coalesce(x.meta->'extended_by_orders','[]'::jsonb) ? o.id::text))) THEN
  v_result:=jsonb_build_object('provider',pay.provider,'provider_payment_id',pay.provider_payment_id,'receipt_id',pay.id,'kind',CASE WHEN jsonb_array_length(p_plan->'effects')>0 THEN 'manual_review' ELSE 'legacy_fulfilled' END,'entitlement_id',ent.id,'subscription_id',sub.id,'access_end_at',ent.expires_at,'intents','[]'::jsonb);
  IF jsonb_array_length(p_plan->'effects')>0 THEN v_result:=v_result||jsonb_build_object('reason','missing_projection','primary_verified',true); END IF;
  INSERT INTO public.paid_primary_fulfillments(order_id,product_id,receipt_id,user_id,result)VALUES(o.id,p_product_id,pay.id,o.user_id,v_result) RETURNING id INTO fid;
  RETURN v_result||jsonb_build_object('operation_id',fid);
 END IF;
 legacy_evidence:=(ent.order_id=o.id AND NOT coalesce((to_jsonb(o)->>'is_trial')::boolean,false)) OR EXISTS(SELECT 1 FROM public.access_grant_ledger l
  WHERE l.source_event_key='gafo:webhook:'||o.id::text AND l.order_id=o.id AND l.user_id=o.user_id
   AND l.target_type='product' AND l.target_key=o.user_id::text||':'||p_product_id::text AND l.status IN('granted','extended'));
 repair_proven:=coalesce(o.purchase_snapshot#>>'{course_access,kind}','')='fixed_exclusive_end'
  OR (o.provider_payment_id=pay.provider_payment_id AND o.meta->>'recovery_access_start_at' IS NOT NULL AND o.meta->>'recovery_expected_end_at' IS NOT NULL)
  OR p_plan#>>'{window,rule}'='three_ds_existing';
 IF coalesce(legacy_evidence,false) AND NOT coalesce(repair_proven,false) THEN
  v_result:=jsonb_build_object('provider',pay.provider,'provider_payment_id',pay.provider_payment_id,'receipt_id',pay.id,'kind','manual_review','reason','legacy_window_unproven','entitlement_id',ent.id,'subscription_id',sub.id,'access_end_at',ent.expires_at,'intents','[]'::jsonb);
  INSERT INTO public.paid_primary_fulfillments(order_id,product_id,receipt_id,user_id,result)VALUES(o.id,p_product_id,pay.id,o.user_id,v_result) RETURNING id INTO fid;
  RETURN v_result||jsonb_build_object('operation_id',fid);
 END IF;
 IF p_plan#>>'{subscription,mode}'<>'none' AND nullif(s->>'tariff_id','')::uuid IS DISTINCT FROM o.tariff_id THEN RAISE EXCEPTION 'paid_fulfillment_tariff_invalid'; END IF;
 IF nullif(s->>'payment_method_id','') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.payment_methods pm WHERE pm.id=(s->>'payment_method_id')::uuid AND pm.user_id=o.user_id)
 THEN RAISE EXCEPTION 'paid_fulfillment_payment_method_invalid'; END IF;
 IF collision.id IS NOT NULL THEN UPDATE public.entitlements SET order_id=NULL,updated_at=now() WHERE id=collision.id; END IF;
 IF ent.id IS NULL THEN
  INSERT INTO public.entitlements(user_id,profile_id,product_id,product_code,status,expires_at,order_id,meta)
   VALUES(o.user_id,o.profile_id,p_product_id,prod.code,'active',(e->>'expires_at')::timestamptz,o.id,e->'meta') RETURNING * INTO ent;
 ELSE
  UPDATE public.entitlements SET product_id=coalesce(product_id,p_product_id),status='active',expires_at=greatest(ent.expires_at,(e->>'expires_at')::timestamptz),order_id=o.id,meta=e->'meta',updated_at=now()
   WHERE id=ent.id RETURNING * INTO ent;
 END IF;
 sr:=jsonb_populate_record(sub,coalesce(s,'{}'::jsonb));
 IF p_plan#>>'{subscription,mode}'<>'none' THEN
  IF sr.access_end_at IS DISTINCT FROM policy_end AND NOT
   (clock_policy IS NULL AND policy_end<now() AND sr.status::text='active' AND sr.next_charge_at=policy_end
    AND sr.access_end_at BETWEEN now()+interval '47 hours 55 minutes' AND now()+interval '48 hours 1 minute')
  THEN RAISE EXCEPTION 'paid_fulfillment_subscription_end_invalid'; END IF;
  IF sr.access_end_at IS NULL OR sr.status::text NOT IN('active','expired','trial') OR sr.tariff_id IS DISTINCT FROM o.tariff_id
  THEN RAISE EXCEPTION 'paid_fulfillment_subscription_fields'; END IF;
 END IF;

 IF p_plan#>>'{subscription,mode}'='insert' THEN
  IF sub.id IS NOT NULL THEN RAISE EXCEPTION 'paid_fulfillment_snapshot_conflict'; END IF;
  INSERT INTO public.subscriptions_v2(user_id,profile_id,order_id,product_id,tariff_id,status,access_start_at,access_end_at,next_charge_at,payment_method_id,auto_renew,billing_type,meta)
   VALUES(o.user_id,o.profile_id,o.id,p_product_id,o.tariff_id,sr.status,sr.access_start_at,sr.access_end_at,sr.next_charge_at,sr.payment_method_id,coalesce(sr.auto_renew,false),coalesce(sr.billing_type,'mit'),sr.meta)RETURNING * INTO sub;
 ELSIF p_plan#>>'{subscription,mode}'='update' THEN
  IF sub.id IS NULL OR (s->>'id')::uuid IS DISTINCT FROM sub.id THEN RAISE EXCEPTION 'paid_fulfillment_snapshot_conflict'; END IF;
  UPDATE public.subscriptions_v2 SET status=sr.status,access_end_at=sr.access_end_at,next_charge_at=sr.next_charge_at,payment_method_id=sr.payment_method_id,
   auto_renew=sr.auto_renew,tariff_id=sr.tariff_id,meta=sr.meta,updated_at=now()WHERE id=sub.id RETURNING * INTO sub;
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements_text(p_plan->'disable_auto_renew_ids') AS w(id)
  WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(p_expected->'cleanup_subscriptions','[]'::jsonb)) AS c(row) WHERE c.row->>'id'=w.id))
 THEN RAISE EXCEPTION 'paid_fulfillment_cleanup_conflict'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(coalesce(p_expected->'cleanup_subscriptions','[]'::jsonb)) LOOP
  SELECT * INTO STRICT cleanup FROM public.subscriptions_v2 WHERE id=(item->>'id')::uuid;
  IF to_jsonb(cleanup) IS DISTINCT FROM item OR cleanup.user_id<>o.user_id OR cleanup.product_id<>p_product_id OR cleanup.id=sub.id THEN RAISE EXCEPTION 'paid_fulfillment_cleanup_conflict'; END IF;
  IF coalesce(p_plan->'disable_auto_renew_ids','[]'::jsonb) ? cleanup.id::text THEN
   UPDATE public.subscriptions_v2 SET auto_renew=false,grace_period_started_at=NULL,grace_period_ends_at=NULL,grace_period_status=NULL,
    meta=coalesce(meta,'{}'::jsonb)||jsonb_build_object('replaced_by_order',o.id,'auto_renew_disabled_reason','manual_payment_new_order'),updated_at=now()WHERE id=cleanup.id;
  END IF;
 END LOOP;
 INSERT INTO public.access_grant_ledger(source_event_key,source_event_type,source_subject_type,source_subject_ref,source_order_id,source_offer_id,action_type,status,reason_code,target_type,target_key,target_ref,user_id,profile_id,order_id,result)
 VALUES('gafo:webhook:'||o.id::text,'webhook','order',o.id::text,o.id,o.offer_id,CASE WHEN p_expected->'subscription'='null'::jsonb THEN 'grant' ELSE 'extend' END,CASE WHEN p_expected->'subscription'='null'::jsonb THEN 'granted' ELSE 'extended' END,'paid_order','product',o.user_id::text||':'||p_product_id::text,sub.id,o.user_id,o.profile_id,o.id,jsonb_build_object('access_start',start_at,'access_end',end_at,'window_days',extract(epoch FROM end_at-start_at)/86400,'source_window_rule',p_plan#>>'{window,rule}','previous_end',p_expected#>>'{subscription,access_end_at}')) ON CONFLICT(source_event_key) DO NOTHING;
 PERFORM 1 FROM public.access_grant_ledger WHERE source_event_key='gafo:webhook:'||o.id::text FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM public.access_grant_ledger WHERE source_event_key='gafo:webhook:'||o.id::text
  AND order_id=o.id AND user_id=o.user_id AND target_type='product' AND target_key=o.user_id::text||':'||p_product_id::text)
 THEN RAISE EXCEPTION 'paid_fulfillment_ledger_lineage_conflict'; END IF;
 INSERT INTO public.audit_logs(actor_type,actor_label,action,target_user_id,meta)
 VALUES('system','grant-access-for-order','admin.grant_access',o.user_id,jsonb_build_object('order_id',o.id,'product_id',p_product_id,'tariff_id',o.tariff_id,'access_start_at',start_at,'access_end_at',end_at,'duration_days',extract(epoch FROM end_at-start_at)/86400,'extended_from',p_expected#>>'{subscription,id}'));
 v_result:=jsonb_build_object('provider',pay.provider,'provider_payment_id',pay.provider_payment_id,'receipt_id',pay.id,'kind','committed','entitlement_manual_edit_last_at',ent.meta->>'manual_access_edit_last_at','entitlement_id',ent.id,'subscription_id',sub.id,'access_start_at',start_at,'access_end_at',end_at);
 INSERT INTO public.paid_primary_fulfillments(order_id,product_id,receipt_id,user_id,result)VALUES(o.id,p_product_id,pay.id,o.user_id,v_result)RETURNING id INTO fid;
 FOR item IN SELECT value FROM jsonb_array_elements(coalesce(p_plan->'effects','[]'::jsonb)) LOOP
  key:=item->>'stage';
  IF key NOT IN('telegram','getcourse','secondary','documents','notification') THEN RAISE EXCEPTION 'paid_fulfillment_effect_invalid'; END IF;
  IF item->'payload' IS NOT NULL AND (key<>'telegram' OR EXISTS(SELECT 1 FROM jsonb_object_keys(item->'payload') v WHERE v<>'notify_customer')
   OR (item#>'{payload,notify_customer}' IS NOT NULL AND jsonb_typeof(item#>'{payload,notify_customer}')<>'boolean'))
  THEN RAISE EXCEPTION 'paid_fulfillment_effect_payload_invalid'; END IF;
  INSERT INTO public.paid_fulfillment_intents(fulfillment_id,stage,payload)VALUES(fid,key,
   jsonb_build_object('order_id',o.id,'receipt_id',pay.id,'product_id',p_product_id,'entitlement_id',ent.id,'subscription_id',sub.id,'access_start_at',start_at,'access_end_at',end_at,'source','paid_primary_commit','kind',key,'user_id',o.user_id,'profile_id',o.profile_id,'tariff_id',o.tariff_id,'offer_id',o.offer_id,'product_code',prod.code,'payment_start_at',pay.paid_at)||CASE WHEN key='telegram' THEN jsonb_build_object('notify_customer',coalesce((item#>>'{payload,notify_customer}')::boolean,true)) ELSE '{}'::jsonb END);
 END LOOP;
 SELECT v_result||jsonb_build_object('operation_id',fid,'intents',coalesce(jsonb_agg(jsonb_build_object('id',id,'stage',stage)),'[]'::jsonb)) INTO v_result
 FROM public.paid_fulfillment_intents WHERE fulfillment_id=fid;
 UPDATE public.paid_primary_fulfillments SET result=v_result WHERE id=fid;
 RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.commit_paid_primary_fulfillment(uuid,uuid,uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.commit_paid_primary_fulfillment(uuid,uuid,uuid,jsonb,jsonb) TO service_role;

-- Application delivery tick, not an agent watcher. Deploy the guarded worker first.
CREATE FUNCTION public.paid_fulfillment_intent_is_eligible(p_intent_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE stage_key text; f public.paid_primary_fulfillments%ROWTYPE; o public.orders_v2%ROWTYPE; p public.payments_v2%ROWTYPE; pr public.products_v2%ROWTYPE; parent public.orders_v2%ROWTYPE; addon boolean; item_id uuid;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'paid_fulfillment_forbidden'; END IF;
 SELECT stage INTO STRICT stage_key FROM public.paid_fulfillment_intents WHERE id=p_intent_id;
 SELECT x.* INTO STRICT f FROM public.paid_primary_fulfillments x JOIN public.paid_fulfillment_intents i ON i.fulfillment_id=x.id WHERE i.id=p_intent_id;
 SELECT * INTO STRICT o FROM public.orders_v2 WHERE id=f.order_id;
 SELECT * INTO STRICT p FROM public.payments_v2 WHERE id=f.receipt_id;
 SELECT * INTO STRICT pr FROM public.products_v2 WHERE id=f.product_id;
 addon:=(pr.code LIKE 'cb_module_%' OR pr.code='prd_08a84b2b7223') AND coalesce(o.meta->>'group_child_order','')='true';
 IF addon THEN
  SELECT * INTO parent FROM public.orders_v2 WHERE id=nullif(o.meta->>'group_primary_order_id','')::uuid;
  addon:=parent.product_id='3e43fb28-8322-41bc-bfee-714731bdc630'::uuid;
 END IF;
 IF f.result->>'kind' NOT IN('committed','replay') OR coalesce(o.is_deleted,false) OR coalesce(p.is_deleted,false)
  OR o.user_id IS DISTINCT FROM f.user_id OR o.product_id IS DISTINCT FROM f.product_id OR p.user_id IS DISTINCT FROM f.user_id
  OR p.provider IS NULL OR p.provider NOT IN('bepaid','stripe') OR p.status IS NULL OR p.status::text NOT IN('succeeded','partially_refunded')
  OR p.amount IS NULL OR p.amount<=0 OR p.amount<=coalesce(p.refunded_amount,0) OR (coalesce(p.refunded_amount,0)<>0 AND NOT coalesce(addon,false))
  OR p.paid_at IS NULL OR nullif(p.provider_payment_id,'') IS NULL OR upper(p.currency) IS DISTINCT FROM upper(o.currency)
  OR NOT EXISTS(SELECT 1 FROM public.tariffs t WHERE t.id=o.tariff_id AND t.product_id=f.product_id)
  OR o.status IS NULL OR o.status::text NOT IN('paid','partial')
  OR coalesce(to_jsonb(p)->>'transaction_type','payment') NOT IN('payment','sale','capture','Платеж')
  OR coalesce(to_jsonb(p)->>'payment_classification',to_jsonb(p)#>>'{meta,payment_classification}','') IN('card_verification','fee','external','refund')
  OR to_jsonb(p)#>>'{provider_response,status}'='authorized' THEN RETURN false; END IF;
 IF stage_key IN('telegram','getcourse','secondary') AND NOT EXISTS(SELECT 1 FROM public.entitlements e
  WHERE e.id=nullif(f.result->>'entitlement_id','')::uuid AND e.user_id=f.user_id AND e.product_id=f.product_id
   AND e.order_id=f.order_id AND e.status='active' AND e.expires_at IS NOT NULL
   AND (f.result->>'access_end_at')::timestamptz>now() AND e.expires_at>=(f.result->>'access_end_at')::timestamptz
   AND e.meta->>'manual_access_edit_last_at' IS NOT DISTINCT FROM f.result->>'entitlement_manual_edit_last_at') THEN RETURN false; END IF;
 IF p.order_id IS DISTINCT FROM o.id AND NOT EXISTS(SELECT 1 FROM public.order_group_items gi JOIN public.order_groups g ON g.id=gi.order_group_id
  WHERE gi.order_id=o.id AND gi.product_id=f.product_id AND g.primary_order_id=p.order_id AND g.status IN('paid','partial_refund') AND g.user_id=o.user_id) THEN RETURN false; END IF;
 IF coalesce(addon,false) THEN
  IF o.status::text<>'paid' OR coalesce(parent.is_deleted,false) OR parent.user_id IS DISTINCT FROM o.user_id OR parent.status::text NOT IN('paid','partial_refund')
   OR coalesce(o.final_price,0)<=0 OR coalesce(o.paid_amount,0)<=0 OR p.order_id IS DISTINCT FROM parent.id OR p.id IS DISTINCT FROM nullif(o.meta->>'group_payment_id','')::uuid THEN RETURN false; END IF;
  SELECT gi.id INTO item_id FROM public.order_group_items gi JOIN public.order_groups g ON g.id=gi.order_group_id
   WHERE gi.order_id=o.id AND gi.product_id=f.product_id AND gi.role='addon' AND g.id=nullif(o.meta->>'order_group_id','')::uuid
    AND g.primary_order_id=parent.id AND g.user_id=o.user_id AND g.status IN('paid','partial_refund');
  IF item_id IS NULL OR EXISTS(SELECT 1 FROM public.payments_v2 x WHERE x.order_id=parent.id AND(x.status::text='refunded' OR(x.amount>0 AND coalesce(x.refunded_amount,0)>=x.amount)))
   OR EXISTS(SELECT 1 FROM public.payment_refund_requests r WHERE r.order_group_item_id=item_id AND r.state<>'failed' AND r.access_action IN('revoke','reduce'))
   OR EXISTS(SELECT 1 FROM public.composable_refund_intents r WHERE r.order_group_item_id=item_id AND r.status NOT IN('failed','cancelled') AND r.access_action IN('revoke','reduce'))
   OR NOT EXISTS(SELECT 1 FROM public.entitlements e WHERE e.order_id=parent.id AND e.product_id=parent.product_id AND e.user_id=o.user_id AND e.status='active' AND e.expires_at>now())
   OR EXISTS(SELECT 1 FROM public.entitlements e WHERE e.order_id=o.id AND(e.status='revoked' OR e.meta->>'manual_access_edit_last_at' IS NOT NULL)) THEN RETURN false; END IF;
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.paid_fulfillment_intent_is_eligible(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.paid_fulfillment_intent_is_eligible(uuid) TO service_role;

DO $schedule$
BEGIN
 IF EXISTS(SELECT 1 FROM cron.job WHERE jobname='paid-fulfillment-worker-tick') THEN
  RAISE EXCEPTION 'paid_fulfillment_scheduler_exists';
 END IF;
 IF (SELECT count(*) FROM vault.secrets WHERE name='bepaid_webhook_realtime_queue_cron_secret')<>1
 THEN RAISE EXCEPTION 'paid_fulfillment_scheduler_key_unavailable'; END IF;
 PERFORM cron.schedule('paid-fulfillment-worker-tick','* * * * *',$tick$
DO $request$
DECLARE v_key text;
BEGIN
 SELECT decrypted_secret INTO STRICT v_key FROM vault.decrypted_secrets WHERE name='bepaid_webhook_realtime_queue_cron_secret';
 IF nullif(btrim(v_key),'') IS NULL THEN RAISE EXCEPTION 'paid_fulfillment_scheduler_key_unavailable'; END IF;
 PERFORM net.http_post(
  url:='https://hdjgkjceownmmnrqqtuz.supabase.co/functions/v1/paid-fulfillment-worker',
  headers:=jsonb_build_object('Content-Type','application/json','x-bepaid-webhook-realtime-cron-secret',v_key),
  body:='{}'::jsonb,timeout_milliseconds:=10000);
END $request$;
$tick$);
END $schedule$;
