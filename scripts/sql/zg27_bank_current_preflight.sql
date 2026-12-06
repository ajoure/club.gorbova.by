-- Read-only preflight. release_ready must be true. Never invoke providers or write data.
WITH constants AS (
  SELECT 'e71c0dbb-baf2-4b6c-a950-bf0f728708af'::uuid product,
    ARRAY['d0fce8c6-473a-49a1-978f-1069d0f012bc'::uuid,'08059eb1-748a-4ad6-8283-e6f1efa2f40f'::uuid] tariffs,
    ARRAY['96af3364-c10d-4215-a305-9ec8fb683101'::uuid,'96af3364-c10d-4215-a305-9ec8fb683102'::uuid] bank_ids,
    '649c3cae8edfa0352874deee4899204a'::text expected_active_md5,
    '(<a class="button" href="#zg27-payment" data-lovable-action="open-zg27-payment">.*?</a>[[:space:]]*(<p class="caption">[^<]*</p>|<div class="row">[[:space:]]*<p class="caption">[^<]*</p>[[:space:]]*</div>))'::text anchor_pattern,
    '<a class="button" style="background:transparent!important;color:var(--accent)!important;border-color:var(--accent)!important" href="#zg27-bank" data-lovable-action="open-zg27-bank">Банковская рассрочка<span class="arrow" aria-hidden="true"></span></a><p class="caption">Заявка на банковскую рассрочку</p>'::text insertion,
    '{"slot_role":"installment_bank","site_button_variant":"installment","zg27":{"policy_version":"zg27-v1","bank":true},"bank_installment":{"rr_runtime":{"enabled":true,"provider":"rr"}}}'::jsonb bank_meta
), existing AS (
 SELECT count(*) FILTER(WHERE is_active IS TRUE AND offer_type='pay_now') pay_now,
   count(*) FILTER(WHERE is_active IS TRUE AND offer_type='invoice') invoice,
   count(*) FILTER(WHERE is_active IS FALSE) inactive,
   md5(coalesce(jsonb_agg(jsonb_build_object('id',id,'tariff_id',tariff_id,'offer_type',offer_type,'payment_method',payment_method,'amount',amount,'is_active',is_active,'button_label',button_label,'sort_order',sort_order,'meta',meta) ORDER BY id)
     FILTER(WHERE is_active IS TRUE AND offer_type<>'bank_installment'),'[]'::jsonb)::text) active_md5
 FROM public.tariff_offers,constants c WHERE tariff_id=ANY(c.tariffs)
), bank AS (
 SELECT count(*) n,
   count(*) FILTER(WHERE id=ANY(c.bank_ids) AND is_active IS TRUE AND offer_type='bank_installment'
     AND payment_method='full_payment' AND button_label='Банковская рассрочка' AND sort_order=20 AND meta=c.bank_meta
     AND ((id=c.bank_ids[1] AND tariff_id=c.tariffs[1] AND amount=1290)
       OR (id=c.bank_ids[2] AND tariff_id=c.tariffs[2] AND amount=890))) valid
 FROM public.tariff_offers,constants c WHERE tariff_id=ANY(c.tariffs)
   AND (offer_type='bank_installment' OR meta->>'slot_role'='installment_bank')
), expected_pages(id,slug,html_id,baseline_md5,tier,internal_slug) AS (VALUES
 ('164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d'::uuid,'1zg27','53903fbf-f263-439e-8492-6de7aafd2d7b','f51c7395495d0dba3d90f75ba2612de0','repeat','zg27povtor'),
 ('d0da405e-0fab-4f52-bbc8-ed30b15317e9'::uuid,'2zg27','b017345e-14fd-498b-b8e4-4bd12bae2d9f','a7d3a66d3d80180bf7f8b01306597387','first','zg27pervoe')
), page_checks AS (
 SELECT e.slug, s.id IS NOT NULL AND s.status='published' AND jsonb_typeof(s.blocks)='array'
   AND (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.blocks)='array' THEN s.blocks ELSE '[]' END) x WHERE x->>'type'='html')=1
   AND (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.blocks)='array' THEN s.blocks ELSE '[]' END) x WHERE x->>'type'='zg27_checkout')=1
   AND (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.blocks)='array' THEN s.blocks ELSE '[]' END) x
     WHERE x->>'type'='zg27_checkout' AND x->'content'=jsonb_build_object('product_id',c.product,'tier',e.tier,'page_slug',e.internal_slug,'section_id','zg27-payment','policy_version','zg27-v1'))=1
   AND md5(replace(h.code,c.insertion,''))=e.baseline_md5
   AND (SELECT count(*) FROM regexp_matches(h.code,'data-lovable-action="open-zg27-payment"','g'))=2
   AND (SELECT count(*) FROM regexp_matches(h.code,'data-lovable-action="open-zg27-bank"','g')) IN(0,2)
   AND (position(c.insertion IN h.code)=0 OR h.code=regexp_replace(replace(h.code,c.insertion,''),c.anchor_pattern,'\1'||c.insertion,'g')) AS valid,
   (SELECT count(*) FROM regexp_matches(h.code,'data-lovable-action="open-zg27-bank"','g')) bank_cta
 FROM expected_pages e CROSS JOIN constants c LEFT JOIN public.site_pages s ON s.id=e.id AND s.slug=e.slug
 LEFT JOIN LATERAL (SELECT x#>>'{content,code}' code FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.blocks)='array' THEN s.blocks ELSE '[]' END) x
   WHERE x->>'type'='html' AND x->>'id'=e.html_id) h ON true
), schedules(id,cycles) AS (VALUES
 ('2fd031d9-f94e-4dac-991a-4e11bc7d0bbb'::uuid,1),('1e3b02c3-3a67-4505-b399-5de565cff20c'::uuid,2),('834a032c-09ae-47a8-b75b-8a828dad3547'::uuid,3),
 ('3a85b4bc-d479-4aa5-bf34-d66625610315'::uuid,1),('8f03fa98-67a0-45a8-aeed-bebef555bf07'::uuid,2),('f94cb0b9-b98d-4162-b0b6-ca17e3d5841a'::uuid,3)
), checks AS (
 SELECT e.pay_now,e.invoice,e.inactive,e.active_md5,b.n bank_offers,b.valid valid_bank_offers,
   (SELECT coalesce(bool_and(coalesce(valid,false)),false) AND count(*)=2 FROM page_checks) pages_valid,
   (SELECT sum(bank_cta) FROM page_checks) bank_cta,
   (SELECT count(*) FROM public.tariffs t WHERE t.id=ANY(c.tariffs) AND t.product_id=c.product AND t.is_active IS TRUE
     AND t.meta->'course_access'='{ "kind":"fixed_exclusive_end", "timezone":"Europe/Minsk", "end_exclusive":"2027-04-30T21:00:00.000Z"}'::jsonb)=2 tariffs_valid,
   (SELECT count(*) FROM schedules s JOIN public.tariff_offers o ON o.id=s.id WHERE o.installment_count=s.cycles AND o.installment_interval_days=30 AND o.first_payment_delay_days=0)=6 schedules_valid,
   (SELECT count(*) FROM public.tariff_offers o WHERE o.id=ANY(c.bank_ids))=b.n bank_ids_uncontested,
   e.active_md5=c.expected_active_md5 AND e.pay_now=6 AND e.invoice=2 baseline_valid
 FROM existing e CROSS JOIN bank b CROSS JOIN constants c
)
SELECT *,
 coalesce(baseline_valid AND tariffs_valid AND schedules_valid AND pages_valid AND bank_ids_uncontested
   AND ((bank_offers=0 AND bank_cta=0) OR (bank_offers=2 AND valid_bank_offers=2 AND bank_cta=4)),false) release_ready,
 CASE WHEN bank_offers=0 AND bank_cta=0 THEN 2 WHEN bank_offers=2 AND bank_cta=4 THEN 0 END expected_offer_inserts,
 CASE WHEN bank_offers=0 AND bank_cta=0 THEN 2 WHEN bank_offers=2 AND bank_cta=4 THEN 0 END expected_page_updates
FROM checks;
