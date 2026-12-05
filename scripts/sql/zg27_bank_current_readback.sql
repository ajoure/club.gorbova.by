-- Read-only post-apply check. Expect 2 bank rows / 4 CTA and exact original eight-offer digest.
SELECT
 (SELECT count(*) FROM public.tariff_offers WHERE tariff_id IN('d0fce8c6-473a-49a1-978f-1069d0f012bc','08059eb1-748a-4ad6-8283-e6f1efa2f40f') AND is_active IS TRUE AND offer_type='bank_installment') AS active_bank_offers,
 (SELECT count(*) FROM public.tariff_offers WHERE tariff_id IN('d0fce8c6-473a-49a1-978f-1069d0f012bc','08059eb1-748a-4ad6-8283-e6f1efa2f40f') AND is_active IS TRUE AND offer_type='pay_now') AS active_pay_now,
 (SELECT count(*) FROM public.tariff_offers WHERE tariff_id IN('d0fce8c6-473a-49a1-978f-1069d0f012bc','08059eb1-748a-4ad6-8283-e6f1efa2f40f') AND is_active IS TRUE AND offer_type='invoice') AS active_invoice,
 (SELECT md5(coalesce(jsonb_agg(jsonb_build_object('id',id,'tariff_id',tariff_id,'offer_type',offer_type,'payment_method',payment_method,'amount',amount,'is_active',is_active,'button_label',button_label,'sort_order',sort_order,'meta',meta) ORDER BY id),'[]'::jsonb)::text)
  FROM public.tariff_offers WHERE tariff_id IN('d0fce8c6-473a-49a1-978f-1069d0f012bc','08059eb1-748a-4ad6-8283-e6f1efa2f40f') AND is_active IS TRUE AND offer_type<>'bank_installment') AS unchanged_eight_md5;
SELECT s.id,s.slug,s.status,h.bank_cta,h.payment_cta,h.html_without_bank_md5
FROM public.site_pages s CROSS JOIN LATERAL (
 SELECT (SELECT count(*) FROM regexp_matches(x#>>'{content,code}','data-lovable-action="open-zg27-bank"','g')) bank_cta,
   (SELECT count(*) FROM regexp_matches(x#>>'{content,code}','data-lovable-action="open-zg27-payment"','g')) payment_cta,
   md5(replace(x#>>'{content,code}','<a class="button" style="background:transparent!important;color:var(--accent)!important;border-color:var(--accent)!important" href="#zg27-bank" data-lovable-action="open-zg27-bank">Банковская рассрочка<span class="arrow" aria-hidden="true"></span></a><p class="caption">Заявка на банковскую рассрочку</p>','')) html_without_bank_md5
 FROM jsonb_array_elements(s.blocks) x WHERE x->>'type'='html'
) h WHERE s.id IN('164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d','d0da405e-0fab-4f52-bbc8-ed30b15317e9') ORDER BY s.slug;
