-- Positive email-activity audience criteria; absent key preserves every legacy audience.
-- An open is an image-loading signal (including automatic client/proxy loads), not proof of reading.
-- The tracking producer populates clicked_at/first_clicked_at only for non-machine clicks.
-- Positive open/click timestamps remain evidence even when a historical delivery status still says queued.
-- No customer rows are modified by this migration.

CREATE OR REPLACE FUNCTION private.broadcast_email_activity_matching_profiles(_activity jsonb)
RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  _event text;
  _campaign uuid;
BEGIN
  IF jsonb_typeof(_activity) IS DISTINCT FROM 'object'
    OR EXISTS (SELECT 1 FROM jsonb_object_keys(_activity) k WHERE k NOT IN ('event','campaign_id'))
    OR jsonb_typeof(_activity->'event') IS DISTINCT FROM 'string'
    OR coalesce(_activity->>'event','') NOT IN ('sent','opened','clicked') THEN
    RAISE EXCEPTION 'email_activity_invalid' USING ERRCODE='22023';
  END IF;
  _event := _activity->>'event';
  IF _activity ? 'campaign_id' THEN
    IF jsonb_typeof(_activity->'campaign_id') IS DISTINCT FROM 'string'
      OR (_activity->>'campaign_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'email_activity_invalid' USING ERRCODE='22023';
    END IF;
    _campaign := (_activity->>'campaign_id')::uuid;
    IF NOT EXISTS (SELECT 1 FROM public.broadcast_campaigns c WHERE c.id=_campaign
      AND ('email'=ANY(c.channels) OR EXISTS(SELECT 1 FROM public.broadcast_deliveries d WHERE d.campaign_id=c.id AND d.channel='email'))) THEN
      RAISE EXCEPTION 'email_activity_campaign_unavailable' USING ERRCODE='22023';
    END IF;
  END IF;

  RETURN QUERY
  WITH evidence AS MATERIALIZED (
    SELECT l.profile_id, l.user_id, lower(btrim(l.to_email)) AS email
    FROM public.email_logs l
    WHERE l.direction='outgoing'
      AND ((_event='sent' AND l.status IN ('sent','accepted','delivered'))
        OR (_event='opened' AND l.opened_at IS NOT NULL) OR (_event='clicked' AND l.clicked_at IS NOT NULL))
      AND (_campaign IS NULL OR lower(l.meta->>'analytics_campaign_id')=_campaign::text
        OR EXISTS(SELECT 1 FROM public.broadcast_deliveries d WHERE d.channel='email' AND d.campaign_id=_campaign AND d.email_log_id=l.id))
    UNION ALL
    SELECT d.profile_id, d.user_id, lower(btrim(d.recipient_key)) AS email
    FROM public.broadcast_deliveries d
    WHERE d.channel='email' AND (_campaign IS NULL OR d.campaign_id=_campaign)
      AND ((_event='sent' AND (d.accepted_at IS NOT NULL OR d.delivered_at IS NOT NULL OR d.status IN ('accepted','sent','delivered')))
        OR (_event='opened' AND d.first_opened_at IS NOT NULL) OR (_event='clicked' AND d.first_clicked_at IS NOT NULL))
  ), matched AS (
    -- A known profile identity always wins; never grant a conflicting same-email contact.
    SELECT p.id FROM evidence e JOIN public.profiles p ON p.id=e.profile_id WHERE e.profile_id IS NOT NULL
    UNION
    SELECT p.id FROM evidence e JOIN public.profiles p ON p.user_id=e.user_id WHERE e.profile_id IS NULL AND e.user_id IS NOT NULL
    UNION
    SELECT p.id FROM evidence e JOIN public.profiles p ON lower(btrim(p.email))=e.email
      WHERE e.profile_id IS NULL AND e.user_id IS NULL AND nullif(e.email,'') IS NOT NULL
  )
  SELECT DISTINCT p.id FROM matched m JOIN public.profiles p ON p.id=m.id WHERE p.merged_to_profile_id IS NULL;
END;
$function$;
REVOKE ALL ON FUNCTION private.broadcast_email_activity_matching_profiles(jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.broadcast_email_activity_campaign_options()
RETURNS TABLE(id uuid,name text,created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $function$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' AND (auth.uid() IS NULL OR NOT coalesce(
    public.has_admin_section_access(auth.uid(),'communication','view')
    OR public.has_role_v2(auth.uid(),'admin') OR public.has_role_v2(auth.uid(),'super_admin'),false)) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT c.id,c.name,c.created_at FROM public.broadcast_campaigns c
  WHERE EXISTS (SELECT 1 FROM public.broadcast_deliveries d WHERE d.campaign_id=c.id AND d.channel='email'
    AND (d.accepted_at IS NOT NULL OR d.delivered_at IS NOT NULL OR d.status IN ('accepted','sent','delivered')
      OR d.first_opened_at IS NOT NULL OR d.first_clicked_at IS NOT NULL
      OR EXISTS(SELECT 1 FROM public.email_logs l WHERE l.id=d.email_log_id AND l.direction='outgoing'
        AND (l.status IN ('sent','accepted','delivered') OR l.opened_at IS NOT NULL OR l.clicked_at IS NOT NULL))))
    OR EXISTS (SELECT 1 FROM public.email_logs l WHERE l.direction='outgoing' AND (l.status IN ('sent','accepted','delivered') OR l.opened_at IS NOT NULL OR l.clicked_at IS NOT NULL)
      AND lower(l.meta->>'analytics_campaign_id')=c.id::text AND 'email'=ANY(c.channels))
  ORDER BY c.created_at DESC,c.id;
END;
$function$;
REVOKE ALL ON FUNCTION public.broadcast_email_activity_campaign_options() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.broadcast_email_activity_campaign_options() TO authenticated,service_role;

CREATE OR REPLACE FUNCTION public.broadcast_email_activity_contract_version()
RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE='42501'; END IF;
  RETURN 1;
END;
$function$;
REVOKE ALL ON FUNCTION public.broadcast_email_activity_contract_version() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.broadcast_email_activity_contract_version() TO service_role;

CREATE OR REPLACE FUNCTION public.resolve_broadcast_audience_user_ids(_filters jsonb)
 RETURNS TABLE(user_id uuid, has_telegram boolean, has_email boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _segment_profile_ids uuid[];
  _email_activity_profile_ids uuid[];
  _include jsonb := COALESCE(_filters->'include', '[]'::jsonb);
  _exclude jsonb := COALESCE(_filters->'exclude', '[]'::jsonb);
  _club_ids uuid[] := CASE
    WHEN jsonb_typeof(_filters->'club_ids') = 'array'
      THEN ARRAY(SELECT (jsonb_array_elements_text(_filters->'club_ids'))::uuid)
    ELSE ARRAY[]::uuid[]
  END;
  _club_membership text := COALESCE(_filters->>'club_membership', 'current');
  _channels text[] := CASE
    WHEN jsonb_typeof(_filters->'channels') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(_filters->'channels'))
    ELSE ARRAY['telegram','email']
  END;
BEGIN
  IF auth.role() <> 'service_role'
     AND NOT public.has_permission(auth.uid(), 'entitlements.manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  -- Missing key preserves the existing audience exactly. A present null/invalid
  -- segment is rejected by the same strict validator used by Telegram funnels.
  IF _filters ? 'funnel_segment' THEN
    PERFORM public.telegram_funnel_validate_segment(_filters->'funnel_segment');
    SELECT coalesce(array_agg(m.profile_id), '{}'::uuid[])
      INTO _segment_profile_ids
      FROM private.telegram_funnel_matching_profiles(_filters->'funnel_segment') AS m(profile_id);
  END IF;

  IF _filters ? 'email_activity' THEN
    SELECT coalesce(array_agg(m.profile_id), '{}'::uuid[])
      INTO _email_activity_profile_ids
      FROM private.broadcast_email_activity_matching_profiles(_filters->'email_activity') AS m(profile_id);
  END IF;

  RETURN QUERY
  WITH
  include_uuid_users AS (
    SELECT (elem #>> '{}')::uuid AS uid
    FROM jsonb_array_elements(_include) AS elem
    WHERE jsonb_typeof(elem) = 'string'
  ),
  include_object_rules AS (
    SELECT
      NULLIF(elem->>'product_id','')::uuid AS product_id,
      COALESCE(elem->>'mode','active_access') AS mode,
      CASE
        WHEN jsonb_typeof(elem->'tariff_ids') = 'array' AND jsonb_array_length(elem->'tariff_ids') > 0
          THEN ARRAY(SELECT (jsonb_array_elements_text(elem->'tariff_ids'))::uuid)
        ELSE NULL
      END AS tariff_ids
    FROM jsonb_array_elements(_include) AS elem
    WHERE jsonb_typeof(elem) = 'object' AND (elem ? 'product_id')
  ),
  include_active_access_ent AS (
    SELECT DISTINCT e.user_id AS uid
    FROM entitlements e
    JOIN include_object_rules r ON r.product_id = e.product_id
    WHERE r.mode = 'active_access'
      AND r.tariff_ids IS NULL
      AND e.status = 'active'
      AND (e.expires_at IS NULL OR e.expires_at > now())
  ),
  include_active_access_sub AS (
    SELECT DISTINCT s.user_id AS uid
    FROM subscriptions_v2 s
    JOIN include_object_rules r
      ON (r.product_id IS NULL OR s.product_id = r.product_id)
     AND s.tariff_id = ANY(r.tariff_ids)
    WHERE r.mode = 'active_access'
      AND r.tariff_ids IS NOT NULL
      AND s.status IN ('active','trial','past_due')
  ),
  include_purchased AS (
    SELECT DISTINCT COALESCE(
      o.user_id,
      (SELECT pr.user_id FROM profiles pr WHERE pr.id = o.profile_id LIMIT 1),
      (SELECT pr.user_id FROM profiles pr WHERE lower(pr.email) = lower(o.customer_email) LIMIT 1)
    ) AS uid
    FROM orders_v2 o
    JOIN include_object_rules r ON r.product_id = o.product_id
    WHERE r.mode = 'purchased'
      AND o.status = 'paid'
      AND COALESCE(o.reconcile_source, '') <> 'rule_engine'
      AND (r.tariff_ids IS NULL OR o.tariff_id = ANY(r.tariff_ids))
  ),
  include_all AS (
    SELECT uid FROM include_uuid_users WHERE uid IS NOT NULL
    UNION
    SELECT uid FROM include_active_access_ent WHERE uid IS NOT NULL
    UNION
    SELECT uid FROM include_active_access_sub WHERE uid IS NOT NULL
    UNION
    SELECT uid FROM include_purchased WHERE uid IS NOT NULL
  ),
  exclude_uuid_users AS (
    SELECT (elem #>> '{}')::uuid AS uid
    FROM jsonb_array_elements(_exclude) AS elem
    WHERE jsonb_typeof(elem) = 'string'
  ),
  exclude_object_rules AS (
    SELECT
      NULLIF(elem->>'product_id','')::uuid AS product_id,
      COALESCE(elem->>'mode','active_access') AS mode,
      CASE
        WHEN jsonb_typeof(elem->'tariff_ids') = 'array' AND jsonb_array_length(elem->'tariff_ids') > 0
          THEN ARRAY(SELECT (jsonb_array_elements_text(elem->'tariff_ids'))::uuid)
        ELSE NULL
      END AS tariff_ids
    FROM jsonb_array_elements(_exclude) AS elem
    WHERE jsonb_typeof(elem) = 'object' AND (elem ? 'product_id')
  ),
  exclude_active_access_ent AS (
    SELECT DISTINCT e.user_id AS uid
    FROM entitlements e
    JOIN exclude_object_rules r ON r.product_id = e.product_id
    WHERE r.mode = 'active_access'
      AND r.tariff_ids IS NULL
      AND e.status = 'active'
      AND (e.expires_at IS NULL OR e.expires_at > now())
  ),
  exclude_active_access_sub AS (
    SELECT DISTINCT s.user_id AS uid
    FROM subscriptions_v2 s
    JOIN exclude_object_rules r
      ON (r.product_id IS NULL OR s.product_id = r.product_id)
     AND s.tariff_id = ANY(r.tariff_ids)
    WHERE r.mode = 'active_access'
      AND r.tariff_ids IS NOT NULL
      AND s.status IN ('active','trial','past_due')
  ),
  exclude_purchased AS (
    SELECT DISTINCT COALESCE(
      o.user_id,
      (SELECT pr.user_id FROM profiles pr WHERE pr.id = o.profile_id LIMIT 1),
      (SELECT pr.user_id FROM profiles pr WHERE lower(pr.email) = lower(o.customer_email) LIMIT 1)
    ) AS uid
    FROM orders_v2 o
    JOIN exclude_object_rules r ON r.product_id = o.product_id
    WHERE r.mode = 'purchased'
      AND o.status = 'paid'
      AND COALESCE(o.reconcile_source, '') <> 'rule_engine'
      AND (r.tariff_ids IS NULL OR o.tariff_id = ANY(r.tariff_ids))
  ),
  exclude_all AS (
    SELECT uid FROM exclude_uuid_users WHERE uid IS NOT NULL
    UNION
    SELECT uid FROM exclude_active_access_ent WHERE uid IS NOT NULL
    UNION
    SELECT uid FROM exclude_active_access_sub WHERE uid IS NOT NULL
    UNION
    SELECT uid FROM exclude_purchased WHERE uid IS NOT NULL
  ),
  base AS (
    SELECT
      p.user_id,
      (p.telegram_user_id IS NOT NULL) AS has_tg,
      (p.email IS NOT NULL AND length(p.email) > 0) AS has_em
    FROM profiles p
    WHERE
      (_segment_profile_ids IS NULL OR p.id = ANY(_segment_profile_ids))
      AND (_email_activity_profile_ids IS NULL OR p.id = ANY(_email_activity_profile_ids))
      AND (
        ('telegram' = ANY(_channels) AND p.telegram_user_id IS NOT NULL)
        OR ('email' = ANY(_channels) AND p.email IS NOT NULL AND length(p.email) > 0)
      )
  ),
  filtered_by_include AS (
    SELECT b.* FROM base b
    WHERE
      (jsonb_array_length(_include) = 0)
      OR EXISTS (SELECT 1 FROM include_all i WHERE i.uid = b.user_id)
  ),
  filtered_by_exclude AS (
    SELECT f.* FROM filtered_by_include f
    WHERE NOT EXISTS (SELECT 1 FROM exclude_all e WHERE e.uid = f.user_id)
  ),
  filtered_by_clubs AS (
    SELECT fbe.*
    FROM filtered_by_exclude fbe
    WHERE
      array_length(_club_ids, 1) IS NULL
      OR EXISTS (
        SELECT 1
        FROM telegram_club_members tcm
        JOIN profiles cp ON cp.id = tcm.profile_id
        WHERE cp.user_id = fbe.user_id
          AND tcm.club_id = ANY(_club_ids)
          AND (
            (_club_membership = 'current' AND tcm.in_chat = true)
            OR (_club_membership = 'ever')
          )
      )
  )
  SELECT DISTINCT fc.user_id, fc.has_tg, fc.has_em
  FROM filtered_by_clubs fc;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_broadcast_audience_contacts(_filters jsonb)
 RETURNS TABLE(profile_id uuid, email text, email_normalized text, user_id uuid, has_account boolean, is_archived boolean, has_telegram boolean, full_name text, telegram_username text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
DECLARE
  _segment_profile_ids uuid[];
  _email_activity_profile_ids uuid[];
  _include jsonb := COALESCE(_filters->'include', '[]'::jsonb);
  _exclude jsonb := COALESCE(_filters->'exclude', '[]'::jsonb);
  _club_ids uuid[] := CASE
    WHEN jsonb_typeof(_filters->'club_ids') = 'array'
      THEN ARRAY(SELECT (jsonb_array_elements_text(_filters->'club_ids'))::uuid)
    ELSE ARRAY[]::uuid[]
  END;
  _club_membership text := COALESCE(_filters->>'club_membership', 'current');
  _include_archived boolean := COALESCE((_filters->>'include_archived')::boolean, false);
BEGIN
  IF auth.role() <> 'service_role'
     AND NOT public.has_permission(auth.uid(), 'entitlements.manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  -- Missing key preserves the existing audience exactly. A present null/invalid
  -- segment is rejected by the same strict validator used by Telegram funnels.
  IF _filters ? 'funnel_segment' THEN
    PERFORM public.telegram_funnel_validate_segment(_filters->'funnel_segment');
    SELECT coalesce(array_agg(m.profile_id), '{}'::uuid[])
      INTO _segment_profile_ids
      FROM private.telegram_funnel_matching_profiles(_filters->'funnel_segment') AS m(profile_id);
  END IF;

  IF _filters ? 'email_activity' THEN
    SELECT coalesce(array_agg(m.profile_id), '{}'::uuid[])
      INTO _email_activity_profile_ids
      FROM private.broadcast_email_activity_matching_profiles(_filters->'email_activity') AS m(profile_id);
  END IF;

  RETURN QUERY
  WITH
  inc_rules AS (
    SELECT
      COALESCE(elem->>'mode','purchased') AS mode,
      NULLIF(elem->>'product_id','')::uuid AS product_id,
      CASE WHEN jsonb_typeof(elem->'tariff_ids')='array' AND jsonb_array_length(elem->'tariff_ids') > 0
        THEN ARRAY(SELECT (jsonb_array_elements_text(elem->'tariff_ids'))::uuid)
        ELSE NULL::uuid[] END AS tariff_ids
    FROM jsonb_array_elements(_include) AS elem
    WHERE jsonb_typeof(elem) = 'object' AND (elem ? 'product_id' OR elem ? 'mode')
  ),
  exc_rules AS (
    SELECT
      COALESCE(elem->>'mode','purchased') AS mode,
      NULLIF(elem->>'product_id','')::uuid AS product_id,
      CASE WHEN jsonb_typeof(elem->'tariff_ids')='array' AND jsonb_array_length(elem->'tariff_ids') > 0
        THEN ARRAY(SELECT (jsonb_array_elements_text(elem->'tariff_ids'))::uuid)
        ELSE NULL::uuid[] END AS tariff_ids
    FROM jsonb_array_elements(_exclude) AS elem
    WHERE jsonb_typeof(elem) = 'object' AND (elem ? 'product_id' OR elem ? 'mode')
  ),
  inc_paid_orders AS (
    SELECT o.profile_id, lower(nullif(trim(o.customer_email),'')) AS email_normalized
    FROM orders_v2 o
    JOIN inc_rules r
      ON r.mode = 'purchased'
     AND (r.product_id IS NULL OR o.product_id = r.product_id)
     AND (r.tariff_ids IS NULL OR o.tariff_id = ANY(r.tariff_ids))
    WHERE o.status = 'paid'
      AND COALESCE(o.reconcile_source,'') <> 'rule_engine'
  ),
  exc_paid_orders AS (
    SELECT o.profile_id, lower(nullif(trim(o.customer_email),'')) AS email_normalized
    FROM orders_v2 o
    JOIN exc_rules r
      ON r.mode = 'purchased'
     AND (r.product_id IS NULL OR o.product_id = r.product_id)
     AND (r.tariff_ids IS NULL OR o.tariff_id = ANY(r.tariff_ids))
    WHERE o.status = 'paid'
      AND COALESCE(o.reconcile_source,'') <> 'rule_engine'
  ),
  inc_candidate_profiles AS (
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN inc_paid_orders ipo ON ipo.profile_id = p.id
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
    UNION
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN inc_paid_orders ipo
      ON ipo.email_normalized = lower(nullif(trim(p.email),''))
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
    UNION
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN public.entitlements e ON e.user_id = p.user_id
    JOIN inc_rules r
      ON r.mode = 'active_access'
     AND r.tariff_ids IS NULL
     AND (r.product_id IS NULL OR e.product_id = r.product_id)
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
      AND p.user_id IS NOT NULL
      AND e.status = 'active'
      AND (e.expires_at IS NULL OR e.expires_at > now())
    UNION
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN public.subscriptions_v2 s ON s.user_id = p.user_id
    JOIN inc_rules r
      ON r.mode = 'active_access'
     AND r.tariff_ids IS NOT NULL
     AND (r.product_id IS NULL OR s.product_id = r.product_id)
     AND s.tariff_id = ANY(r.tariff_ids)
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
      AND p.user_id IS NOT NULL
      AND s.status IN ('active','trial','past_due')
  ),
  exc_candidate_profiles AS (
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN exc_paid_orders epo ON epo.profile_id = p.id
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
    UNION
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN exc_paid_orders epo
      ON epo.email_normalized = lower(nullif(trim(p.email),''))
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
    UNION
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN public.entitlements e ON e.user_id = p.user_id
    JOIN exc_rules r
      ON r.mode = 'active_access'
     AND r.tariff_ids IS NULL
     AND (r.product_id IS NULL OR e.product_id = r.product_id)
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
      AND p.user_id IS NOT NULL
      AND e.status = 'active'
      AND (e.expires_at IS NULL OR e.expires_at > now())
    UNION
    SELECT DISTINCT p.id AS profile_id
    FROM public.profiles p
    JOIN public.subscriptions_v2 s ON s.user_id = p.user_id
    JOIN exc_rules r
      ON r.mode = 'active_access'
     AND r.tariff_ids IS NOT NULL
     AND (r.product_id IS NULL OR s.product_id = r.product_id)
     AND s.tariff_id = ANY(r.tariff_ids)
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
      AND p.user_id IS NOT NULL
      AND s.status IN ('active','trial','past_due')
  ),
  base_profiles AS (
    SELECT p.id AS profile_id
    FROM public.profiles p
    WHERE p.email IS NOT NULL AND length(trim(p.email)) > 0
      AND (
        (SELECT count(*) FROM inc_rules) = 0
        OR p.id IN (SELECT profile_id FROM inc_candidate_profiles)
      )
      AND p.id NOT IN (SELECT profile_id FROM exc_candidate_profiles)
  ),
  filtered AS (
    SELECT
      p.id AS profile_id,
      p.email,
      lower(nullif(trim(p.email),'')) AS email_normalized,
      p.user_id,
      (p.user_id IS NOT NULL) AS has_account,
      (COALESCE(p.is_archived, false) OR p.status = 'archived') AS is_archived,
      (p.telegram_user_id IS NOT NULL) AS has_telegram,
      p.full_name,
      p.telegram_username
    FROM public.profiles p
    JOIN base_profiles bp ON bp.profile_id = p.id
    WHERE
      (_segment_profile_ids IS NULL OR p.id = ANY(_segment_profile_ids))
      AND (_email_activity_profile_ids IS NULL OR p.id = ANY(_email_activity_profile_ids))
      AND (_include_archived OR NOT (COALESCE(p.is_archived, false) OR p.status = 'archived'))
    AND
      (
        array_length(_club_ids, 1) IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.telegram_club_members tcm
          WHERE tcm.profile_id = p.id
            AND tcm.club_id = ANY(_club_ids)
            AND (
              (_club_membership = 'current' AND tcm.in_chat = true)
              OR (_club_membership IN ('ever','any'))
            )
        )
      )
  ),
  dedup AS (
    SELECT f.*,
      row_number() OVER (
        PARTITION BY f.email_normalized
        ORDER BY f.has_account DESC, f.is_archived ASC, f.profile_id ASC
      ) AS rn
    FROM filtered f
    WHERE f.email_normalized IS NOT NULL
  )
  SELECT
    d.profile_id,
    d.email,
    d.email_normalized,
    d.user_id,
    d.has_account,
    d.is_archived,
    d.has_telegram,
    d.full_name,
    d.telegram_username
  FROM dedup d
  WHERE d.rn = 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_sms_broadcast_contacts(_filters jsonb)
 RETURNS TABLE(profile_id uuid, email text, email_normalized text, user_id uuid, has_account boolean, is_archived boolean, has_telegram boolean, full_name text, telegram_username text, phone_e164 text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  _segment_profile_ids uuid[];
  _email_activity_profile_ids uuid[];
  _include jsonb := COALESCE(_filters->'include', '[]'::jsonb);
  _exclude jsonb := COALESCE(_filters->'exclude', '[]'::jsonb);
  _club_ids uuid[] := CASE
    WHEN jsonb_typeof(_filters->'club_ids') = 'array'
      THEN ARRAY(SELECT (jsonb_array_elements_text(_filters->'club_ids'))::uuid)
    ELSE ARRAY[]::uuid[]
  END;
  _club_membership text := COALESCE(_filters->>'club_membership', 'current');
  _include_archived boolean := COALESCE((_filters->>'include_archived')::boolean, false);
  _system_bypass boolean := COALESCE((_filters->>'__system_bypass')::boolean, false);
  _field text;
  _rule jsonb;
BEGIN
  IF _filters?'hasActiveSubscription' OR _filters?'productId' OR _filters?'productIds' OR _filters?'tariffId' OR _filters?'tariffIds' OR _filters?'clubId' THEN RAISE EXCEPTION 'sms_legacy_filter_unsupported';END IF;
  FOREACH _field IN ARRAY ARRAY['include','exclude'] LOOP
    IF _filters ? _field THEN
      IF jsonb_typeof(_filters->_field) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'sms_filter_invalid'; END IF;
      FOR _rule IN SELECT value FROM jsonb_array_elements(_filters->_field) LOOP
        IF jsonb_typeof(_rule)='string' THEN
          PERFORM (_rule #>> '{}')::uuid;
          IF (_rule #>> '{}') IS NULL THEN RAISE EXCEPTION 'sms_filter_invalid'; END IF;
          CONTINUE;
        END IF;
        IF jsonb_typeof(_rule) IS DISTINCT FROM 'object' OR NOT (_rule?'mode' OR _rule?'product_id')
          OR EXISTS(SELECT 1 FROM jsonb_object_keys(_rule) k WHERE k NOT IN ('mode','product_id','tariff_ids'))
          OR coalesce(_rule->>'mode','purchased') NOT IN ('purchased','active_access')
          OR (_rule?'tariff_ids' AND jsonb_typeof(_rule->'tariff_ids') IS DISTINCT FROM 'array') THEN RAISE EXCEPTION 'sms_filter_invalid'; END IF;
        PERFORM NULLIF(_rule->>'product_id','')::uuid;
        IF _rule?'tariff_ids' THEN
          IF EXISTS(SELECT 1 FROM jsonb_array_elements(_rule->'tariff_ids') v WHERE jsonb_typeof(v) IS DISTINCT FROM 'string') THEN RAISE EXCEPTION 'sms_filter_invalid'; END IF;
          PERFORM (jsonb_array_elements_text(_rule->'tariff_ids'))::uuid;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
  IF (_filters?'club_ids' AND jsonb_typeof(_filters->'club_ids') IS DISTINCT FROM 'array')
    OR (_filters?'club_membership' AND _club_membership NOT IN ('current','ever','any')) THEN RAISE EXCEPTION 'sms_filter_invalid'; END IF;
  -- Missing key preserves the existing audience exactly. A present null/invalid
  -- segment is rejected by the same strict validator used by Telegram funnels.
  IF _filters ? 'funnel_segment' THEN
    PERFORM public.telegram_funnel_validate_segment(_filters->'funnel_segment');
    SELECT coalesce(array_agg(m.profile_id), '{}'::uuid[])
      INTO _segment_profile_ids
      FROM private.telegram_funnel_matching_profiles(_filters->'funnel_segment') AS m(profile_id);
  END IF;

  IF _filters ? 'email_activity' THEN
    SELECT coalesce(array_agg(m.profile_id), '{}'::uuid[])
      INTO _email_activity_profile_ids
      FROM private.broadcast_email_activity_matching_profiles(_filters->'email_activity') AS m(profile_id);
  END IF;

  RETURN QUERY
  WITH
  inc_rules AS (
    SELECT
      COALESCE(elem->>'mode','purchased') AS mode,
      NULLIF(elem->>'product_id','')::uuid AS product_id,
      CASE WHEN jsonb_typeof(elem->'tariff_ids')='array' AND jsonb_array_length(elem->'tariff_ids') > 0
        THEN ARRAY(SELECT (jsonb_array_elements_text(elem->'tariff_ids'))::uuid)
        ELSE NULL::uuid[] END AS tariff_ids
    FROM jsonb_array_elements(_include) AS elem
    WHERE jsonb_typeof(elem) = 'object' AND (elem ? 'product_id' OR elem ? 'mode')
  ),
  exc_rules AS (
    SELECT
      COALESCE(elem->>'mode','purchased') AS mode,
      NULLIF(elem->>'product_id','')::uuid AS product_id,
      CASE WHEN jsonb_typeof(elem->'tariff_ids')='array' AND jsonb_array_length(elem->'tariff_ids') > 0
        THEN ARRAY(SELECT (jsonb_array_elements_text(elem->'tariff_ids'))::uuid)
        ELSE NULL::uuid[] END AS tariff_ids
    FROM jsonb_array_elements(_exclude) AS elem
    WHERE jsonb_typeof(elem) = 'object' AND (elem ? 'product_id' OR elem ? 'mode')
  ),
  base_contacts AS (
    SELECT
      p.id AS profile_id,
      p.email,
      lower(nullif(trim(p.email),'')) AS email_normalized,
      p.user_id,
      (p.user_id IS NOT NULL) AS has_account,
      (COALESCE(p.is_archived, false) OR p.status = 'archived') AS is_archived,
      (p.telegram_user_id IS NOT NULL) AS has_telegram,
      p.full_name,
      p.telegram_username, public.sms_normalize_phone(p.phone) AS phone_e164
    FROM public.profiles p
    WHERE public.sms_normalize_phone(p.phone) IS NOT NULL AND p.merged_to_profile_id IS NULL
      AND (jsonb_typeof(_filters->'direct_user_ids') IS DISTINCT FROM 'array' OR p.user_id::text IN(SELECT jsonb_array_elements_text(_filters->'direct_user_ids')))
      AND (jsonb_typeof(_filters->'direct_profile_ids') IS DISTINCT FROM 'array' OR p.id::text IN(SELECT jsonb_array_elements_text(_filters->'direct_profile_ids')))
  ),
  inc_purchased_contacts AS (
    SELECT DISTINCT bc.profile_id
    FROM base_contacts bc
    JOIN public.orders_v2 o
      ON (o.profile_id = bc.profile_id
          OR (bc.user_id IS NOT NULL AND o.user_id = bc.user_id))
    JOIN inc_rules r
      ON r.mode = 'purchased'
     AND (r.product_id IS NULL OR o.product_id = r.product_id)
     AND (r.tariff_ids IS NULL OR o.tariff_id = ANY(r.tariff_ids))
    WHERE o.status = 'paid'
      AND COALESCE(o.reconcile_source,'') <> 'rule_engine'
  ),
  inc_active_access_contacts AS (
    SELECT DISTINCT bc.profile_id
    FROM base_contacts bc
    JOIN public.entitlements e ON e.user_id = bc.user_id
    JOIN inc_rules r
      ON r.mode = 'active_access'
     AND (r.product_id IS NULL OR e.product_id = r.product_id)
    WHERE e.status = 'active'
      AND (e.expires_at IS NULL OR e.expires_at > now())
      AND bc.user_id IS NOT NULL
  ),
  inc_all AS (
    SELECT profile_id FROM inc_purchased_contacts
    UNION
    SELECT profile_id FROM inc_active_access_contacts
    UNION
    SELECT bc.profile_id FROM base_contacts bc JOIN jsonb_array_elements(_include) v ON jsonb_typeof(v)='string' AND bc.user_id::text=(v #>> '{}')
  ),
  exc_purchased_contacts AS (
    SELECT DISTINCT bc.profile_id
    FROM base_contacts bc
    JOIN public.orders_v2 o
      ON (o.profile_id = bc.profile_id
          OR (bc.user_id IS NOT NULL AND o.user_id = bc.user_id))
    JOIN exc_rules r
      ON r.mode = 'purchased'
     AND (r.product_id IS NULL OR o.product_id = r.product_id)
     AND (r.tariff_ids IS NULL OR o.tariff_id = ANY(r.tariff_ids))
    WHERE o.status = 'paid'
      AND COALESCE(o.reconcile_source,'') <> 'rule_engine'
  ),
  exc_active_access_contacts AS (
    SELECT DISTINCT bc.profile_id
    FROM base_contacts bc
    JOIN public.entitlements e ON e.user_id = bc.user_id
    JOIN exc_rules r
      ON r.mode = 'active_access'
     AND (r.product_id IS NULL OR e.product_id = r.product_id)
    WHERE e.status = 'active'
      AND (e.expires_at IS NULL OR e.expires_at > now())
      AND bc.user_id IS NOT NULL
  ),
  exc_all AS (
    SELECT profile_id FROM exc_purchased_contacts
    UNION
    SELECT profile_id FROM exc_active_access_contacts
    UNION
    SELECT bc.profile_id FROM base_contacts bc JOIN jsonb_array_elements(_exclude) v ON jsonb_typeof(v)='string' AND bc.user_id::text=(v #>> '{}')
  ),
  filtered AS (
    SELECT bc.*
    FROM base_contacts bc
    WHERE
      (_segment_profile_ids IS NULL OR bc.profile_id = ANY(_segment_profile_ids))
      AND (_email_activity_profile_ids IS NULL OR bc.profile_id = ANY(_email_activity_profile_ids))
      AND (jsonb_array_length(_include) = 0
       OR EXISTS (SELECT 1 FROM inc_all i WHERE i.profile_id = bc.profile_id))
    AND
      NOT EXISTS (SELECT 1 FROM exc_all e WHERE e.profile_id = bc.profile_id)
    AND
      (_include_archived OR NOT bc.is_archived)
    AND
      (
        array_length(_club_ids, 1) IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.telegram_club_members tcm
          WHERE tcm.profile_id = bc.profile_id
            AND tcm.club_id = ANY(_club_ids)
            AND (
              (_club_membership = 'current' AND tcm.in_chat = true)
              OR (_club_membership IN ('ever','any'))
            )
        )
      )
  ),
  dedup AS (
    SELECT f.*,
      row_number() OVER (
        PARTITION BY f.phone_e164
        ORDER BY f.has_account DESC, f.is_archived ASC, f.profile_id ASC
      ) AS rn
    FROM filtered f
    WHERE f.phone_e164 IS NOT NULL
  )
  SELECT
    d.profile_id,
    d.email,
    d.email_normalized,
    d.user_id,
    d.has_account,
    d.is_archived,
    d.has_telegram,
    d.full_name,
    d.telegram_username, d.phone_e164
  FROM dedup d
  WHERE d.rn = 1 OR _filters->>'__sms_keep_duplicates'='true';
END;
$function$;
