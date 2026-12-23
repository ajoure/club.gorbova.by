-- CLOSED by default: deliberately no release row. Never insert an enabled release in this migration.
CREATE TABLE public.zg27_charge_release (
 id boolean PRIMARY KEY DEFAULT true CHECK(id), version uuid NOT NULL DEFAULT gen_random_uuid(),
 enabled boolean NOT NULL DEFAULT false, expires_at timestamptz NOT NULL,
 allowed_ids uuid[] NOT NULL DEFAULT '{}', max_run_count integer NOT NULL CHECK(max_run_count>0),
 max_run_minor bigint NOT NULL CHECK(max_run_minor>0), max_day_count integer NOT NULL CHECK(max_day_count>0),
 max_day_minor bigint NOT NULL CHECK(max_day_minor>0)
);
CREATE TABLE public.zg27_charge_claims (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL, release_version uuid NOT NULL,
 source text NOT NULL CHECK(source IN ('cron','manual')), installment_id uuid NOT NULL REFERENCES public.installment_payments(id),
 order_id uuid NOT NULL REFERENCES public.orders_v2(id), amount_minor bigint NOT NULL CHECK(amount_minor>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 -- Reservations are never automatically released, including failures and unknown outcomes.
 state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','dispatched','unknown','settled','failed')),
 UNIQUE(run_id,order_id)
);
CREATE UNIQUE INDEX zg27_charge_order_hold ON public.zg27_charge_claims(order_id)
 WHERE state IN ('reserved','dispatched','unknown');
CREATE TABLE public.zg27_charge_runs (
 id uuid PRIMARY KEY, source text NOT NULL CHECK(source IN ('cron','manual')),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.zg27_charge_release ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zg27_charge_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.zg27_charge_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.zg27_charge_release, public.zg27_charge_claims, public.zg27_charge_runs FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.zg27_charge_release, public.zg27_charge_claims, public.zg27_charge_runs TO service_role;

CREATE FUNCTION public.claim_zg27_charge_v1(p_id uuid,p_run uuid,p_source text,p_dry_run boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp
SET lock_timeout='3s' SET statement_timeout='15s' AS $$
DECLARE
 g public.zg27_charge_release%ROWTYPE; i public.installment_payments%ROWTYPE;
 o public.orders_v2%ROWTYPE; c uuid; n bigint; a numeric; minor bigint;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 IF p_id IS NULL OR p_run IS NULL OR p_source NOT IN ('cron','manual') OR p_source IS NULL OR p_dry_run IS NULL THEN RAISE EXCEPTION 'invalid_request'; END IF;
 -- A single transaction serializes budget reservation across cron and manual invocations.
 PERFORM pg_advisory_xact_lock(hashtextextended('zg27-charge-budget-v1',0));
 SELECT * INTO g FROM public.zg27_charge_release WHERE id;
 SELECT * INTO i FROM public.installment_payments WHERE id=p_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('allowed',false,'reason','missing'); END IF;
 SELECT * INTO o FROM public.orders_v2 WHERE id=i.order_id FOR UPDATE;
 -- Identity is derived from the order, never from browser parameters or subscription metadata.
 IF o.product_id IS DISTINCT FROM 'e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid OR NOT coalesce(o.meta ? 'zg27_installment',false) THEN RETURN jsonb_build_object('allowed',false,'reason','not_zg27'); END IF;
 SELECT * INTO i FROM public.installment_payments WHERE id=p_id FOR UPDATE;
 minor:=round(i.amount*100);
 IF i.status::text<>'pending' OR i.payment_number<=1 OR i.user_id IS DISTINCT FROM o.user_id
   OR i.currency IS DISTINCT FROM 'BYN' OR i.due_date>now() OR minor<=0 OR i.amount*100<>minor
   OR coalesce(o.is_deleted,false) OR o.status::text IN ('canceled','refunded') THEN
   RETURN jsonb_build_object('allowed',false,'reason','debt_changed'); END IF;
 IF EXISTS(SELECT 1 FROM public.installment_payments x WHERE x.order_id=o.id AND (
   x.status::text='processing' OR (x.status::text IN ('pending','failed') AND (x.due_date,x.payment_number,x.id)<(i.due_date,i.payment_number,i.id)))) THEN
   RETURN jsonb_build_object('allowed',false,'reason','older_or_processing'); END IF;
 IF EXISTS(SELECT 1 FROM public.zg27_charge_claims x WHERE x.order_id=o.id AND
   (x.run_id=p_run OR x.state IN ('reserved','dispatched','unknown'))) THEN
   RETURN jsonb_build_object('allowed',false,'reason','order_hold'); END IF;
 IF EXISTS(SELECT 1 FROM public.payment_links l WHERE l.status='active' AND (l.expires_at IS NULL OR l.expires_at>now())
   AND (l.meta->'debt_transfer'->>'source_order_id'=o.id::text OR l.meta->'repayment'->>'original_order_id'=o.id::text)) THEN
   RETURN jsonb_build_object('allowed',false,'reason','active_repayment_link'); END IF;
 IF EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.order_id=o.id AND NOT coalesce(p.is_deleted,false)
   AND (p.status::text IN ('pending','processing','refunded','partially_refunded') OR coalesce(p.refunded_amount,0)>0)) THEN
   RETURN jsonb_build_object('allowed',false,'reason','money_hold'); END IF;
 IF minor>(SELECT round((o.final_price-coalesce(sum(p.amount),0))*100) FROM public.payments_v2 p WHERE p.order_id=o.id AND p.status::text='succeeded' AND NOT coalesce(p.is_deleted,false)) THEN
 RETURN jsonb_build_object('allowed',false,'reason','balance_changed'); END IF;
 IF g.id IS NULL OR NOT g.enabled OR g.expires_at<=now() THEN
   RETURN jsonb_build_object('allowed',false,'reason','gate_closed','candidate',true,'amount_minor',minor); END IF;
 IF NOT (p_id=ANY(g.allowed_ids)) THEN RETURN jsonb_build_object('allowed',false,'reason','not_allowlisted'); END IF;
 IF EXISTS(SELECT 1 FROM public.zg27_charge_runs WHERE id=p_run AND (source<>p_source OR created_at<(now() AT TIME ZONE 'UTC')::date AT TIME ZONE 'UTC')) THEN
   RETURN jsonb_build_object('allowed',false,'reason','run_conflict'); END IF;
 SELECT count(*),coalesce(sum(amount_minor),0) INTO n,a FROM public.zg27_charge_claims WHERE run_id=p_run;
 IF n>=g.max_run_count OR a+minor>g.max_run_minor THEN RETURN jsonb_build_object('allowed',false,'reason','run_limit'); END IF;
 SELECT count(*),coalesce(sum(amount_minor),0) INTO n,a FROM public.zg27_charge_claims
 WHERE created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
 IF n>=g.max_day_count OR a+minor>g.max_day_minor THEN RETURN jsonb_build_object('allowed',false,'reason','day_limit'); END IF;
 IF p_dry_run THEN RETURN jsonb_build_object('allowed',true,'candidate',true,'amount_minor',minor,
 'available_count',least(g.max_run_count-(SELECT count(*) FROM public.zg27_charge_claims WHERE run_id=p_run),g.max_day_count-n),
 'available_minor',least(g.max_run_minor-(SELECT coalesce(sum(amount_minor),0) FROM public.zg27_charge_claims WHERE run_id=p_run),g.max_day_minor-a)); END IF;
 INSERT INTO public.zg27_charge_runs(id,source) VALUES(p_run,p_source) ON CONFLICT DO NOTHING;
 INSERT INTO public.zg27_charge_claims(run_id,release_version,source,installment_id,order_id,amount_minor)
 VALUES(p_run,g.version,p_source,p_id,o.id,minor) RETURNING id INTO c;
 UPDATE public.installment_payments SET status='processing',last_attempt_at=now(),charge_attempts=coalesce(charge_attempts,0)+1
 WHERE id=p_id AND status::text='pending';
 IF NOT FOUND THEN RAISE EXCEPTION 'claim_lost'; END IF;
 INSERT INTO public.audit_logs(actor_type,action,meta) VALUES('system','zg27.charge_reserved',jsonb_build_object('claim_id',c,'run_id',p_run,'installment_id',p_id,'amount_minor',minor));
 RETURN jsonb_build_object('allowed',true,'claim_id',c,'amount_minor',minor);
END $$;
REVOKE ALL ON FUNCTION public.claim_zg27_charge_v1(uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_zg27_charge_v1(uuid,uuid,text,boolean) TO service_role;

CREATE FUNCTION public.authorize_zg27_dispatch_v1(p_claim uuid,p_payment uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' AS $$
DECLARE c public.zg27_charge_claims%ROWTYPE; g public.zg27_charge_release%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'service_only'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('zg27-charge-budget-v1',0));
 SELECT * INTO c FROM public.zg27_charge_claims WHERE id=p_claim FOR UPDATE;
 SELECT * INTO g FROM public.zg27_charge_release WHERE id;
 IF c.id IS NULL OR c.state<>'reserved' OR g.id IS NULL OR NOT g.enabled OR g.expires_at<=now()
 OR c.release_version<>g.version OR NOT(c.installment_id=ANY(g.allowed_ids)) THEN RETURN false; END IF;
 PERFORM id FROM public.orders_v2 WHERE id=c.order_id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM public.payment_links l WHERE status='active' AND (expires_at IS NULL OR expires_at>now())
 AND (l.meta->'debt_transfer'->>'source_order_id'=c.order_id::text OR l.meta->'repayment'->>'original_order_id'=c.order_id::text)) THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.installment_payments i JOIN public.payments_v2 p ON p.id=p_payment
 WHERE i.id=c.installment_id AND i.payment_id=p.id AND i.status::text='processing' AND p.status::text='processing'
 AND p.order_id=c.order_id AND p.user_id=i.user_id AND p.currency='BYN' AND round(p.amount*100)=c.amount_minor
 AND round(i.amount*100)=c.amount_minor AND NOT coalesce(p.is_deleted,false) AND coalesce(p.refunded_amount,0)=0) THEN RETURN false; END IF;
 IF c.amount_minor>(SELECT round((o.final_price-coalesce((SELECT sum(p.amount) FROM public.payments_v2 p WHERE p.order_id=o.id AND p.status::text='succeeded' AND NOT coalesce(p.is_deleted,false)),0))*100) FROM public.orders_v2 o WHERE o.id=c.order_id) THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.order_id=c.order_id AND p.id<>p_payment AND NOT coalesce(p.is_deleted,false) AND (p.status::text IN ('pending','processing','refunded','partially_refunded') OR coalesce(p.refunded_amount,0)>0)) THEN RETURN false; END IF;
 UPDATE public.zg27_charge_claims SET state='dispatched' WHERE id=p_claim;
 INSERT INTO public.audit_logs(actor_type,action,meta) VALUES('system','zg27.dispatch_authorized',jsonb_build_object('claim_id',p_claim,'payment_id',p_payment));
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.authorize_zg27_dispatch_v1(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.authorize_zg27_dispatch_v1(uuid,uuid) TO service_role;

-- Enforce the shared source-order contract without changing paused PR835.
CREATE FUNCTION public.zg27_repayment_link_hold_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp SET lock_timeout='3s' AS $$
DECLARE source_id uuid;
BEGIN
 IF NEW.status IS DISTINCT FROM 'active' OR (NEW.expires_at IS NOT NULL AND NEW.expires_at<=now()) THEN RETURN NEW; END IF;
 source_id:=coalesce(NEW.meta->'debt_transfer'->>'source_order_id',NEW.meta->'repayment'->>'original_order_id')::uuid;
 IF source_id IS NULL THEN RETURN NEW; END IF;
 PERFORM id FROM public.orders_v2 WHERE id=source_id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM public.zg27_charge_claims WHERE order_id=source_id AND state IN ('reserved','dispatched','unknown')) THEN
 RAISE EXCEPTION 'zg27_charge_order_hold'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.zg27_repayment_link_hold_v1() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER zg27_repayment_link_hold BEFORE INSERT OR UPDATE ON public.payment_links
FOR EACH ROW EXECUTE FUNCTION public.zg27_repayment_link_hold_v1();
CREATE POLICY zg27_release_service ON public.zg27_charge_release FOR ALL TO service_role USING(true) WITH CHECK(true);
CREATE POLICY zg27_claims_service ON public.zg27_charge_claims FOR ALL TO service_role USING(true) WITH CHECK(true);
CREATE POLICY zg27_runs_service ON public.zg27_charge_runs FOR ALL TO service_role USING(true) WITH CHECK(true);

CREATE FUNCTION public.zg27_charge_receipt_state_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 IF NEW.payment_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.status::text='succeeded' AND EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.id=NEW.payment_id
 AND p.order_id=NEW.order_id AND p.user_id=NEW.user_id AND p.status::text='succeeded'
 AND p.currency=NEW.currency AND p.amount=NEW.amount AND NOT coalesce(p.is_deleted,false) AND coalesce(p.refunded_amount,0)=0) THEN
 UPDATE public.zg27_charge_claims SET state='settled' WHERE installment_id=NEW.id AND state IN ('reserved','dispatched','unknown');
 ELSIF NEW.status::text IN ('pending','failed') AND EXISTS(SELECT 1 FROM public.payments_v2 p WHERE p.id=NEW.payment_id
 AND p.order_id=NEW.order_id AND p.user_id=NEW.user_id AND p.status::text='failed') THEN
 UPDATE public.zg27_charge_claims SET state='failed' WHERE installment_id=NEW.id AND state IN ('reserved','dispatched','unknown');
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.zg27_charge_receipt_state_v1() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER zg27_charge_receipt_state AFTER UPDATE OF status ON public.installment_payments
FOR EACH ROW EXECUTE FUNCTION public.zg27_charge_receipt_state_v1();

CREATE FUNCTION public.zg27_release_audit_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
 NEW.version:=gen_random_uuid();
 INSERT INTO public.audit_logs(actor_type,action,meta) VALUES('system','zg27.release_changed',jsonb_build_object('version',NEW.version,'enabled',NEW.enabled));
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.zg27_release_audit_v1() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER zg27_release_audit BEFORE INSERT OR UPDATE ON public.zg27_charge_release
FOR EACH ROW EXECUTE FUNCTION public.zg27_release_audit_v1();
