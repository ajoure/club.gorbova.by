-- Only reconcile deliveries with an explicit durable queue row. Never backfill
-- old synchronous campaigns and never replay an uncertain SMTP transaction.
ALTER TABLE public.broadcast_templates ADD COLUMN email_queue_dispatch_started_at timestamptz;

CREATE FUNCTION public.reconcile_broadcast_email_queue(_account_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_outcomes jsonb; v_updated integer := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('broadcast-email:' || _account_id::text,0)) THEN
    RETURN jsonb_build_object('busy',true);
  END IF;
  -- Canonical acceptance always wins, including failure of the final queue write.
  UPDATE public.broadcast_email_queue q SET status='accepted',error_code=NULL,updated_at=now()
    FROM public.broadcast_deliveries d WHERE d.id=q.delivery_id AND q.account_id=_account_id
      AND q.status<>'accepted' AND d.accepted_at IS NOT NULL;
  UPDATE public.broadcast_email_queue q SET status='uncertain',error_code='smtp_outcome_unknown',updated_at=now()
    WHERE q.account_id=_account_id AND q.status='processing' AND q.updated_at<now()-interval '10 minutes';
  -- Terminal queue results must also terminate canonical pending counters. Unknown
  -- outcomes are represented as failed+outcome_unknown, never as retry candidates.
  SELECT jsonb_agg(jsonb_build_object('id',d.id,'status',CASE WHEN q.status='accepted' THEN 'accepted' ELSE 'failed' END,
      'provider','smtp','error_code',q.error_code,'metadata',jsonb_build_object('email_queue',true,'outcome_unknown',q.status='uncertain')))
    INTO v_outcomes
    FROM public.broadcast_email_queue q JOIN public.broadcast_deliveries d ON d.id=q.delivery_id
    WHERE q.account_id=_account_id AND q.status IN ('accepted','failed','uncertain') AND d.status='queued' AND d.accepted_at IS NULL;
  IF v_outcomes IS NOT NULL THEN
    PERFORM public.analytics_apply_delivery_outcomes(v_outcomes);
    v_updated := jsonb_array_length(v_outcomes);
  END IF;
  -- A terminal canonical result cannot remain an eligible queued payload.
  UPDATE public.broadcast_email_queue q SET status='failed',error_code=coalesce(d.error_code,'delivery_terminal'),updated_at=now()
    FROM public.broadcast_deliveries d WHERE d.id=q.delivery_id AND q.account_id=_account_id
      AND q.status IN ('queued','processing') AND d.accepted_at IS NULL AND d.status IN ('failed','bounced','skipped');
  -- An interrupted dispatcher cannot silently strand a schedule. Quarantine
  -- its future scheduling without replaying payloads or changing old runs.
  UPDATE public.broadcast_templates SET status='paused',updated_at=now(),
    metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('email_queue_dispatch_error','dispatch_interrupted_no_retry')
    WHERE email_queue_dispatch_started_at<now()-interval '10 minutes' AND status IN ('scheduled','recurring');
  -- Dispatch advances the schedule but does not claim delivery completion.
  -- Finish only queue-owned templates after all associated runs are terminal.
  WITH owned AS (
    SELECT DISTINCT r.template_id FROM public.broadcast_runs r
    JOIN public.broadcast_deliveries d ON d.run_id=r.id
    JOIN public.broadcast_email_queue q ON q.delivery_id=d.id
    WHERE q.account_id=_account_id AND r.template_id IS NOT NULL
  ), stats AS (
    SELECT r.template_id,sum(r.sent_count)::integer AS sent,sum(r.failed_count)::integer AS failed,
      count(*) FILTER(WHERE r.finished_at IS NULL AND r.campaign_id IN (SELECT d.campaign_id FROM public.broadcast_deliveries d JOIN public.broadcast_email_queue q ON q.delivery_id=d.id WHERE q.account_id=_account_id))::integer AS pending,
      max(r.finished_at) FILTER(WHERE r.campaign_id IN (SELECT d.campaign_id FROM public.broadcast_deliveries d JOIN public.broadcast_email_queue q ON q.delivery_id=d.id WHERE q.account_id=_account_id)) AS finished,
      max(r.started_at) FILTER(WHERE r.campaign_id IN (SELECT d.campaign_id FROM public.broadcast_deliveries d JOIN public.broadcast_email_queue q ON q.delivery_id=d.id WHERE q.account_id=_account_id)) AS started
    FROM public.broadcast_runs r JOIN owned o ON o.template_id=r.template_id GROUP BY r.template_id
  )
  UPDATE public.broadcast_templates t SET
    sent_count=s.sent,failed_count=s.failed,
    status=CASE WHEN t.next_run_at IS NULL THEN 'sent' ELSE t.status END,
    sent_at=s.finished,updated_at=now()
    FROM stats s WHERE t.id=s.template_id AND s.pending=0
      AND t.email_queue_dispatch_started_at IS NULL
      AND t.last_run_at >= s.started
      AND NOT EXISTS (SELECT 1 FROM public.broadcast_runs newer WHERE newer.template_id=t.id AND NOT newer.dry_run AND newer.started_at>s.started)
      AND t.send_mode IN ('scheduled','recurring') AND t.status IN ('scheduled','recurring')
      AND (t.sent_count IS DISTINCT FROM s.sent OR t.failed_count IS DISTINCT FROM s.failed OR t.sent_at IS DISTINCT FROM s.finished OR (t.next_run_at IS NULL AND t.status<>'sent'));
  RETURN jsonb_build_object('reconciled',v_updated);
END;
$$;
REVOKE ALL ON FUNCTION public.reconcile_broadcast_email_queue(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_broadcast_email_queue(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_manual_broadcast_emails(_account_id uuid)
RETURNS SETOF public.broadcast_email_queue
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('broadcast-email:' || _account_id::text,0)) THEN RETURN; END IF;
  PERFORM public.reconcile_broadcast_email_queue(_account_id);
  -- A lost worker has an unknown SMTP outcome. Never automatically reclaim it.
  IF EXISTS (SELECT 1 FROM public.broadcast_email_queue WHERE account_id=_account_id AND status='processing') THEN RETURN; END IF;
  INSERT INTO public.broadcast_email_queue_gate(account_id) VALUES (_account_id) ON CONFLICT DO NOTHING;
  IF EXISTS (SELECT 1 FROM public.broadcast_email_queue_gate WHERE account_id=_account_id AND next_batch_at>now()) THEN RETURN; END IF;
  UPDATE public.broadcast_email_queue_gate SET next_batch_at=now()+interval '1 minute' WHERE account_id=_account_id;
  RETURN QUERY
    WITH picked AS (
      SELECT q.delivery_id FROM public.broadcast_email_queue q
      JOIN public.broadcast_deliveries d ON d.id=q.delivery_id
      WHERE q.account_id=_account_id AND q.status='queued' AND q.next_attempt_at<=now()
        AND d.channel='email' AND d.status='queued' AND d.accepted_at IS NULL
      ORDER BY q.next_attempt_at,q.delivery_id LIMIT 10 FOR UPDATE OF q SKIP LOCKED
    )
    UPDATE public.broadcast_email_queue q SET status='processing',attempts=q.attempts+1,updated_at=now()
    FROM picked WHERE q.delivery_id=picked.delivery_id RETURNING q.*;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_manual_broadcast_emails(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_manual_broadcast_emails(uuid) TO service_role;

