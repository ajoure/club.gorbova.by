-- Extend the canonical segment AST/evaluator; reuse the existing email evidence matcher.
-- No customer DML, ACL changes, senders, schedules or data backfill.
-- Negative opened/clicked means sent in this scope AND no recorded event.
BEGIN;
CREATE OR REPLACE FUNCTION public.telegram_funnel_segment_node_ids(p_node jsonb,p_depth integer DEFAULT 0) RETURNS text[] LANGUAGE plpgsql IMMUTABLE SET search_path='' AS $$
DECLARE child jsonb;ids text[];allowed text[];k text;
BEGIN
 IF p_depth>6 OR jsonb_typeof(p_node) IS DISTINCT FROM 'object' OR coalesce(p_node->>'id','')!~'^[A-Za-z0-9_-]{1,64}$' THEN RAISE EXCEPTION 'funnel_segment_invalid';END IF;
 ids:=ARRAY[p_node->>'id'];k:=p_node->>'kind';
 IF p_node?'op' THEN
  allowed:=ARRAY['id','op','args'];
  IF p_node->>'op' NOT IN('and','or') OR jsonb_typeof(p_node->'args') IS DISTINCT FROM 'array' OR jsonb_array_length(p_node->'args') NOT BETWEEN 1 AND 30 THEN RAISE EXCEPTION 'funnel_segment_group_invalid';END IF;
  FOR child IN SELECT value FROM jsonb_array_elements(p_node->'args') LOOP ids:=ids||public.telegram_funnel_segment_node_ids(child,p_depth+1);END LOOP;
 ELSE
  IF k IN('product','year','cohort','tag','email_activity') AND jsonb_typeof(p_node->'negate') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'funnel_segment_negate_required';END IF;
  IF k IN('product','year','cohort') THEN PERFORM (p_node->>'product_id')::uuid;IF p_node->>'product_id' IS NULL THEN RAISE EXCEPTION 'funnel_segment_product_required';END IF;END IF;
  CASE k
   WHEN 'email_activity' THEN
    allowed:=ARRAY['id','kind','event','campaign_id','negate'];
    IF jsonb_typeof(p_node->'event') IS DISTINCT FROM 'string' OR coalesce(p_node->>'event','') NOT IN('sent','opened','clicked') THEN RAISE EXCEPTION 'funnel_segment_email_event_invalid'; END IF;
    IF p_node?'campaign_id' AND (jsonb_typeof(p_node->'campaign_id') IS DISTINCT FROM 'string' OR coalesce(p_node->>'campaign_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RAISE EXCEPTION 'funnel_segment_email_campaign_invalid'; END IF;
   WHEN 'product' THEN
    allowed:=ARRAY['id','kind','relation','product_id','negate','tariff_ids'];
    IF coalesce(p_node->>'relation','') NOT IN('purchased','attended','active_access') THEN RAISE EXCEPTION 'funnel_segment_relation_invalid';END IF;
    IF p_node?'tariff_ids' THEN IF jsonb_typeof(p_node->'tariff_ids') IS DISTINCT FROM 'array' OR jsonb_array_length(p_node->'tariff_ids') NOT BETWEEN 1 AND 30 THEN RAISE EXCEPTION 'funnel_segment_tariffs_invalid';END IF;FOR child IN SELECT value FROM jsonb_array_elements(p_node->'tariff_ids') LOOP PERFORM (child#>>'{}')::uuid;END LOOP;END IF;
   WHEN 'year' THEN allowed:=ARRAY['id','kind','product_id','year','negate'];IF jsonb_typeof(p_node->'year') IS DISTINCT FROM 'number' OR (p_node->>'year')::numeric<>trunc((p_node->>'year')::numeric) OR (p_node->>'year')::int NOT BETWEEN 2000 AND 2200 THEN RAISE EXCEPTION 'funnel_segment_year_invalid';END IF;
   WHEN 'cohort' THEN allowed:=ARRAY['id','kind','product_id','flow_id','negate'];IF p_node->>'flow_id' IS NULL THEN RAISE EXCEPTION 'funnel_segment_flow_required';END IF;PERFORM (p_node->>'flow_id')::uuid;
   WHEN 'tag' THEN allowed:=ARRAY['id','kind','tag','negate'];IF jsonb_typeof(p_node->'tag') IS DISTINCT FROM 'string' OR length(btrim(p_node->>'tag')) NOT BETWEEN 1 AND 80 THEN RAISE EXCEPTION 'funnel_segment_tag_invalid';END IF;
   WHEN 'field' THEN
    allowed:=ARRAY['id','kind','field','operator','value'];
    IF coalesce(p_node->>'field','') NOT IN('country','city','source','status','marketing_consent','was_club_member') OR coalesce(p_node->>'operator','') NOT IN('eq','neq','is_set','is_not_set') THEN RAISE EXCEPTION 'funnel_segment_field_invalid';END IF;
    IF p_node->>'operator' IN('eq','neq') AND (jsonb_typeof(p_node->'value') IS DISTINCT FROM CASE WHEN p_node->>'field' IN('marketing_consent','was_club_member') THEN 'boolean' ELSE 'string' END) THEN RAISE EXCEPTION 'funnel_segment_value_invalid';END IF;
   ELSE RAISE EXCEPTION 'funnel_segment_kind_invalid';
  END CASE;
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_node)t WHERE NOT t=ANY(allowed)) THEN RAISE EXCEPTION 'funnel_segment_unknown_key';END IF;
 IF p_depth=0 AND (WITH RECURSIVE nodes(n) AS (SELECT p_node UNION ALL SELECT c FROM nodes CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN n?'op' THEN n->'args' ELSE '[]'::jsonb END)c) SELECT count(*) FROM nodes WHERE n->>'kind'='email_activity')>10 THEN RAISE EXCEPTION 'funnel_segment_email_limit'; END IF;
 RETURN ids;
END $$;

CREATE OR REPLACE FUNCTION public.telegram_funnel_segment_evaluate(p_node jsonb,p_facts jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path='' AS $$
DECLARE child jsonb;positive boolean;rows jsonb;actual jsonb;
BEGIN
 IF p_node?'op' THEN
  IF p_node->>'op'='and' THEN FOR child IN SELECT value FROM jsonb_array_elements(p_node->'args') LOOP IF NOT public.telegram_funnel_segment_evaluate(child,p_facts) THEN RETURN false;END IF;END LOOP;RETURN true;
  ELSE FOR child IN SELECT value FROM jsonb_array_elements(p_node->'args') LOOP IF public.telegram_funnel_segment_evaluate(child,p_facts) THEN RETURN true;END IF;END LOOP;RETURN false;END IF;
 END IF;
 CASE p_node->>'kind'
 WHEN 'email_activity' THEN
  actual:=p_facts->'email_activity'->((p_node->>'event')||':'||coalesce(lower(p_node->>'campaign_id'),'*'));
  IF jsonb_typeof(actual->'matched') IS DISTINCT FROM 'boolean' OR jsonb_typeof(actual->'sent') IS DISTINCT FROM 'boolean' OR jsonb_typeof(actual->'blocked') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'funnel_segment_email_facts_required'; END IF;
  IF (p_node->>'negate')::boolean THEN
   RETURN NOT (actual->>'blocked')::boolean AND NOT (actual->>'matched')::boolean AND (p_node->>'event'='sent' OR (actual->>'sent')::boolean);
  END IF;
  RETURN (actual->>'matched')::boolean;
 WHEN 'field' THEN
  actual:=p_facts->'fields'->(p_node->>'field');
  IF p_node->>'operator'='is_not_set' THEN RETURN actual IS NULL OR actual='null'::jsonb OR actual='""'::jsonb;END IF;
  IF actual IS NULL OR actual='null'::jsonb OR actual='""'::jsonb THEN RETURN false;END IF;
  RETURN CASE p_node->>'operator' WHEN 'is_set' THEN true WHEN 'eq' THEN actual=p_node->'value' WHEN 'neq' THEN actual<>p_node->'value' ELSE false END;
 WHEN 'tag' THEN positive:=(p_facts->'tags') ? (p_node->>'tag');
 WHEN 'product' THEN
  rows:=p_facts->CASE p_node->>'relation' WHEN 'purchased' THEN 'purchases' WHEN 'attended' THEN 'participations' ELSE 'active_access' END;
  SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(rows)r WHERE r->>'product_id'=p_node->>'product_id' AND(NOT p_node?'tariff_ids' OR(p_node->'tariff_ids') ? (r->>'tariff_id'))) INTO positive;
 ELSE
  rows:=(SELECT coalesce(jsonb_agg(r),'[]') FROM jsonb_array_elements(p_facts->'participations')r WHERE r->>'product_id'=p_node->>'product_id');
  IF(p_node->>'negate')::boolean AND EXISTS(SELECT 1 FROM jsonb_array_elements(rows)r WHERE r->>CASE WHEN p_node->>'kind'='year' THEN 'year' ELSE 'flow_id' END IS NULL) THEN RETURN false;END IF;
  SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(rows)r WHERE CASE WHEN p_node->>'kind'='year' THEN r->>'year'=p_node->>'year' ELSE r->>'flow_id'=p_node->>'flow_id' END) INTO positive;
 END CASE;
 RETURN CASE WHEN(p_node->>'negate')::boolean THEN NOT coalesce(positive,false) ELSE coalesce(positive,false) END;
END $$;

CREATE OR REPLACE FUNCTION private.broadcast_email_activity_negative_exclusions(_activity jsonb)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $negative$
 WITH RECURSIVE evidence AS MATERIALIZED (
  SELECT l.profile_id,l.user_id,lower(btrim(l.to_email)) email FROM public.email_logs l
  WHERE l.direction='outgoing'
   AND (_activity->>'event'='sent' OR (_activity->>'event'='opened' AND l.opened_at IS NOT NULL) OR (_activity->>'event'='clicked' AND l.clicked_at IS NOT NULL))
   AND (NOT _activity?'campaign_id' OR lower(l.meta->>'analytics_campaign_id')=lower(_activity->>'campaign_id')
    OR EXISTS(SELECT 1 FROM public.broadcast_deliveries d WHERE d.channel='email' AND d.campaign_id=(_activity->>'campaign_id')::uuid AND d.email_log_id=l.id))
  UNION ALL
  SELECT d.profile_id,d.user_id,lower(btrim(d.recipient_key)) FROM public.broadcast_deliveries d
  WHERE d.channel='email' AND (NOT _activity?'campaign_id' OR d.campaign_id=(_activity->>'campaign_id')::uuid)
   AND (_activity->>'event'='sent' OR (_activity->>'event'='opened' AND d.first_opened_at IS NOT NULL) OR (_activity->>'event'='clicked' AND d.first_clicked_at IS NOT NULL))
 ), identities(id) AS (
  (SELECT e.profile_id FROM evidence e WHERE e.profile_id IS NOT NULL
   UNION SELECT p.id FROM public.profiles p JOIN evidence e ON p.user_id=e.user_id WHERE e.user_id IS NOT NULL
   UNION SELECT p.id FROM public.profiles p JOIN evidence e ON lower(btrim(p.email))=e.email WHERE nullif(e.email,'') IS NOT NULL)
  UNION
  SELECT p.merged_to_profile_id FROM identities i JOIN public.profiles p ON p.id=i.id WHERE p.merged_to_profile_id IS NOT NULL
 ), known AS MATERIALIZED (SELECT p.id,lower(btrim(p.email)) email FROM identities i JOIN public.profiles p ON p.id=i.id)
 SELECT k.id FROM known k UNION SELECT p.id FROM public.profiles p JOIN known k ON lower(btrim(p.email))=k.email WHERE nullif(k.email,'') IS NOT NULL;
$negative$;
REVOKE ALL ON FUNCTION private.broadcast_email_activity_negative_exclusions(jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.telegram_funnel_bulk_facts(p_segment jsonb)
RETURNS TABLE(profile_id uuid,facts jsonb) LANGUAGE plpgsql STABLE SET search_path='' AS $bulk$
DECLARE bought uuid[];attended uuid[];accessed uuid[];need_tags boolean;
BEGIN
 PERFORM public.telegram_funnel_validate_segment(p_segment);
 WITH RECURSIVE nodes(n)AS(SELECT p_segment->'root' UNION ALL SELECT child FROM nodes CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN n?'op' THEN n->'args' ELSE '[]'::jsonb END)child)
 SELECT coalesce(array_agg(DISTINCT(n->>'product_id')::uuid)FILTER(WHERE n->>'kind' IN('year','cohort') OR(n->>'kind'='product' AND n->>'relation' IN('purchased','attended'))),'{}'),
 coalesce(array_agg(DISTINCT(n->>'product_id')::uuid)FILTER(WHERE n->>'kind' IN('year','cohort') OR(n->>'kind'='product' AND n->>'relation'='attended')),'{}'),
 coalesce(array_agg(DISTINCT(n->>'product_id')::uuid)FILTER(WHERE n->>'kind'='product' AND n->>'relation'='active_access'),'{}'),
 coalesce(bool_or(n->>'kind'='tag'),false) INTO bought,attended,accessed,need_tags FROM nodes;
 RETURN QUERY
 WITH p AS MATERIALIZED(SELECT pr.* FROM public.profiles pr WHERE pr.is_archived IS NOT TRUE AND pr.status IS DISTINCT FROM 'archived' AND pr.merged_to_profile_id IS NULL),
 email_nodes AS MATERIALIZED (
  WITH RECURSIVE nodes(n) AS (SELECT p_segment->'root' UNION ALL SELECT c FROM nodes CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN n?'op' THEN n->'args' ELSE '[]'::jsonb END)c)
  SELECT n FROM nodes WHERE n->>'kind'='email_activity'
 ), email_scopes AS MATERIALIZED (
  SELECT n-'id'-'kind'-'negate' activity,bool_or((n->>'negate')::boolean) need_negative FROM email_nodes GROUP BY 1
 ), email_evidence AS MATERIALIZED (
  SELECT es.activity,m.profile_id,true matched,false blocked,false sent FROM email_scopes es
   CROSS JOIN LATERAL private.broadcast_email_activity_matching_profiles(es.activity) m(profile_id)
  UNION ALL
  SELECT es.activity,m.profile_id,false,true,false FROM email_scopes es
   CROSS JOIN LATERAL private.broadcast_email_activity_negative_exclusions(es.activity) m(profile_id) WHERE es.need_negative
  UNION ALL
  SELECT es.activity,m.profile_id,false,false,true FROM email_scopes es
   CROSS JOIN LATERAL private.broadcast_email_activity_matching_profiles(es.activity||jsonb_build_object('event','sent')) m(profile_id)
   WHERE es.need_negative AND es.activity->>'event'<>'sent'
 ), email_flags AS MATERIALIZED (
  SELECT ee.activity,ee.profile_id,bool_or(ee.matched) matched,bool_or(ee.blocked) blocked,bool_or(ee.sent) sent FROM email_evidence ee GROUP BY ee.activity,ee.profile_id
 ), email_json AS MATERIALIZED (
  SELECT p.id pid,jsonb_object_agg((es.activity->>'event')||':'||coalesce(lower(es.activity->>'campaign_id'),'*'),jsonb_build_object('matched',coalesce(ef.matched,false),'sent',coalesce(ef.sent,false),'blocked',coalesce(ef.blocked,false))) v
  FROM p CROSS JOIN email_scopes es LEFT JOIN email_flags ef ON ef.profile_id=p.id AND ef.activity=es.activity GROUP BY p.id
 ), order_links AS MATERIALIZED(
 SELECT p.id pid,o.id oid FROM p JOIN public.orders_v2 o ON o.profile_id=p.id WHERE o.product_id=ANY(bought)
 UNION SELECT p.id,o.id FROM p JOIN public.orders_v2 o ON p.user_id IS NOT NULL AND o.user_id=p.user_id WHERE o.product_id=ANY(bought)),
 refunds AS MATERIALIZED(SELECT DISTINCT pm.order_id FROM public.payments_v2 pm WHERE cardinality(bought)>0 AND pm.is_deleted IS NOT TRUE AND(pm.status::text='refunded' OR coalesce(pm.refunded_amount,0)>0 OR pm.transaction_type='refund')),
 money AS MATERIALIZED(SELECT pm.order_id,pm.currency,sum(pm.amount)amount FROM public.payments_v2 pm WHERE cardinality(bought)>0 AND pm.is_deleted IS NOT TRUE AND pm.status::text='succeeded' AND pm.amount>0 GROUP BY pm.order_id,pm.currency),
 candidate AS MATERIALIZED(SELECT links.pid,o.* FROM order_links links JOIN public.orders_v2 o ON o.id=links.oid WHERE true
 AND o.is_deleted IS NOT TRUE AND o.status::text='paid' AND NOT coalesce(o.is_trial,false)
 AND coalesce(o.meta->>'financial_kind','') NOT IN('gift','test','sandbox','referral_redemption')
 AND coalesce(o.meta->>'is_test','false')<>'true' AND coalesce(o.meta->>'is_gift','false')<>'true'
 AND coalesce(o.meta->>'prior_purchase_verification','')<>'rejected' AND NOT coalesce(o.meta,'{}')?'rejected_at'
 AND coalesce(o.purchase_snapshot->>'historical_purchase_type',o.meta->>'historical_purchase_type','') NOT IN('module_only_standalone','module_child_purchase','module_purchase')
 AND NOT EXISTS(SELECT 1 FROM refunds r WHERE r.order_id=o.id)
),purchases AS MATERIALIZED(SELECT o.* FROM candidate o LEFT JOIN money m ON m.order_id=o.id AND m.currency=o.currency WHERE(o.final_price>0 AND coalesce(m.amount,0)>=o.final_price)
 OR(o.reconcile_source='owner_confirmed_historical' AND o.meta->>'history_only'='true' AND o.meta->>'owner_confirmed_paid'='true' AND nullif(o.meta->>'historical_batch_id','') IS NOT NULL AND nullif(o.meta->>'historical_idempotency_key','') IS NOT NULL AND jsonb_typeof(o.meta->'source_refs')='array' AND jsonb_array_length(o.meta->'source_refs')>0)
 OR(o.deal_date IS NOT NULL AND ((o.meta->>'import_source'='patch4' AND nullif(o.meta->>'gc_deal_id','') IS NOT NULL) OR(o.meta->>'import_source'='csv_active_import' AND nullif(o.meta->>'source_file','') IS NOT NULL AND o.meta?'source_row_num') OR(o.meta->>'import_source'='revision_7101ed3c' AND o.product_id='7101ed3c-7839-4a74-ad95-aa0660369b22'::uuid)))
),entitlement_links AS MATERIALIZED(
 SELECT p.id pid,e.id eid FROM p JOIN public.entitlements e ON e.profile_id=p.id WHERE e.product_id=ANY(attended||accessed)
 UNION SELECT p.id,e.id FROM p JOIN public.entitlements e ON p.user_id IS NOT NULL AND e.user_id=p.user_id WHERE e.product_id=ANY(attended||accessed)),
 subscription_links AS MATERIALIZED(
 SELECT p.id pid,s.id sid FROM p JOIN public.subscriptions_v2 s ON s.profile_id=p.id WHERE s.product_id=ANY(attended||accessed)
 UNION SELECT p.id,s.id FROM p JOIN public.subscriptions_v2 s ON p.user_id IS NOT NULL AND s.user_id=p.user_id WHERE s.product_id=ANY(attended||accessed)),
 enrollments AS(
 SELECT ep.pid,e.product_id,NULL::uuid tariff_id,o.flow_id FROM entitlement_links ep JOIN public.entitlements e ON e.id=ep.eid LEFT JOIN public.orders_v2 o ON o.id=e.order_id
 WHERE e.status IN('active','expired') AND coalesce(e.meta->>'source_type','') NOT IN('test','sandbox','trial') AND coalesce(e.meta->>'is_test','false')<>'true'
 AND coalesce(e.meta->>'historical_purchase_type','') NOT IN('module_only_standalone','module_child_purchase','module_purchase')
 AND(coalesce(e.meta->>'granted_by','')<>'rule_engine_product_access' OR(e.meta->>'historical_purchase_type'='base_tariff_purchase' AND EXISTS(SELECT 1 FROM purchases proof WHERE proof.pid=ep.pid AND proof.id::text=e.meta->>'prior_purchase_order_id' AND proof.product_id=e.product_id)))
 AND(e.order_id IS NULL OR(o.id IS NOT NULL AND o.is_deleted IS NOT TRUE AND o.status::text IN('paid','partial') AND NOT coalesce(o.is_trial,false) AND coalesce(o.meta->>'is_test','false')<>'true' AND coalesce(o.meta->>'prior_purchase_verification','')<>'rejected' AND coalesce(o.purchase_snapshot->>'historical_purchase_type',o.meta->>'historical_purchase_type','') NOT IN('module_only_standalone','module_child_purchase','module_purchase') AND NOT EXISTS(SELECT 1 FROM refunds r WHERE r.order_id=o.id))) AND e.product_id=ANY(attended)
 UNION ALL SELECT sp.pid,sub.product_id,sub.tariff_id,coalesce(sub.flow_id,o.flow_id) FROM subscription_links sp JOIN public.subscriptions_v2 sub ON sub.id=sp.sid LEFT JOIN public.orders_v2 o ON o.id=sub.order_id
 WHERE sub.status::text IN('active','expired','superseded') AND sub.access_start_at<=statement_timestamp() AND NOT coalesce(sub.is_trial,false)
 AND coalesce(sub.meta->>'source_type','') NOT IN('test','sandbox','trial','rule_engine') AND coalesce(sub.meta->>'is_test','false')<>'true'
 AND coalesce(sub.meta->>'historical_purchase_type',o.meta->>'historical_purchase_type','') NOT IN('module_only_standalone','module_child_purchase','module_purchase')
 AND(sub.order_id IS NULL OR(o.id IS NOT NULL AND o.is_deleted IS NOT TRUE AND o.status::text IN('paid','partial') AND NOT coalesce(o.is_trial,false) AND coalesce(o.meta->>'is_test','false')<>'true' AND coalesce(o.meta->>'prior_purchase_verification','')<>'rejected' AND coalesce(o.purchase_snapshot->>'historical_purchase_type',o.meta->>'historical_purchase_type','') NOT IN('module_only_standalone','module_child_purchase','module_purchase') AND NOT EXISTS(SELECT 1 FROM refunds r WHERE r.order_id=o.id))) AND sub.product_id=ANY(attended)
 UNION ALL SELECT pid,product_id,tariff_id,flow_id FROM purchases WHERE product_id=ANY(attended) AND reconcile_source='owner_confirmed_historical' AND purchase_snapshot->>'historical_purchase_type'='base_tariff_purchase'
),access AS(
 SELECT ep.pid,e.product_id,NULL::uuid tariff_id FROM entitlement_links ep JOIN public.entitlements e ON e.id=ep.eid WHERE e.product_id=ANY(accessed) AND e.status='active' AND(e.expires_at IS NULL OR e.expires_at>statement_timestamp())
 UNION ALL SELECT sp.pid,s.product_id,s.tariff_id FROM subscription_links sp JOIN public.subscriptions_v2 s ON s.id=sp.sid WHERE s.product_id=ANY(accessed) AND s.status::text='active' AND s.access_start_at<=statement_timestamp() AND s.access_end_at>statement_timestamp()
),purchase_json AS(SELECT pid,jsonb_agg(jsonb_build_object('product_id',product_id,'tariff_id',tariff_id))v FROM purchases GROUP BY pid),
 enrollment_json AS(SELECT e.pid,jsonb_agg(jsonb_build_object('product_id',e.product_id,'tariff_id',e.tariff_id,'flow_id',e.flow_id,'year',extract(year FROM fl.start_date AT TIME ZONE 'Europe/Minsk')::int))v FROM enrollments e LEFT JOIN public.flows fl ON fl.id=e.flow_id GROUP BY e.pid),
 access_json AS(SELECT pid,jsonb_agg(jsonb_build_object('product_id',product_id,'tariff_id',tariff_id))v FROM access GROUP BY pid),
 tag_json AS(SELECT t.profile_id pid,jsonb_agg(t.tag ORDER BY t.tag)v FROM public.telegram_funnel_profile_tags t WHERE need_tags GROUP BY t.profile_id)
 SELECT p.id,jsonb_build_object('purchases',coalesce(pj.v,'[]'),'participations',coalesce(ej.v,'[]'),'active_access',coalesce(aj.v,'[]'),'tags',coalesce(tj.v,'[]'),
 'email_activity',coalesce(em.v,'{}'::jsonb),'fields',jsonb_build_object('country',p.country,'city',p.city,'source',p.source,'status',p.status,'marketing_consent',p.marketing_consent,'was_club_member',p.was_club_member))
 FROM p LEFT JOIN email_json em ON em.pid=p.id LEFT JOIN purchase_json pj ON pj.pid=p.id LEFT JOIN enrollment_json ej ON ej.pid=p.id LEFT JOIN access_json aj ON aj.pid=p.id LEFT JOIN tag_json tj ON tj.pid=p.id;
END $bulk$;

CREATE OR REPLACE FUNCTION public.telegram_funnel_segment_matches(p_profile uuid,p_node jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $compat$
BEGIN
 IF EXISTS (WITH RECURSIVE nodes(n) AS (SELECT p_node UNION ALL SELECT c FROM nodes CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN n?'op' THEN n->'args' ELSE '[]'::jsonb END)c) SELECT 1 FROM nodes WHERE n->>'kind'='email_activity') THEN
  RETURN EXISTS(SELECT 1 FROM private.telegram_funnel_matching_profiles(jsonb_build_object('version',1,'root',p_node)) m WHERE m=p_profile);
 END IF;
 RETURN public.telegram_funnel_segment_evaluate(p_node,public.telegram_funnel_profile_facts(p_profile));
END $compat$;

COMMIT;
