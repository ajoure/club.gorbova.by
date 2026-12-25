CREATE OR REPLACE FUNCTION public.recover_installment_replacement_v1(p_actor uuid,p_link uuid,p_mode text,p_evidence text DEFAULT '',p_proof jsonb DEFAULT '{}')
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
   IF NOT EXISTS(SELECT 1 FROM public.provider_subscriptions WHERE provider='bepaid' AND provider_subscription_id=own.provider_subscription_id AND order_id=o.id AND user_id=o.user_id AND subscription_v2_id=own.subscription_v2_id) THEN RAISE EXCEPTION 'repayment_recovery_provider_binding_requires_review'; END IF;
   IF proof_state IS NULL OR proof_state NOT IN ('canceled','cancelled','expired','failed') THEN RAISE EXCEPTION 'repayment_recovery_bank_proof'; END IF;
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
