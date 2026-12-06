-- Supersedes the UNAPPLIED 20261119211122 release payload; do not run both.
-- Configuration only: 1zg27 is repeat (890 BYN), 2zg27 is first (1290 BYN).
-- One DO statement is atomic under the managed executor; no outer BEGIN/COMMIT.
DO $bank_current$
DECLARE
  product constant uuid := 'e71c0dbb-baf2-4b6c-a950-bf0f728708af';
  first_tariff constant uuid := 'd0fce8c6-473a-49a1-978f-1069d0f012bc';
  repeat_tariff constant uuid := '08059eb1-748a-4ad6-8283-e6f1efa2f40f';
  expected_active_md5 constant text := '649c3cae8edfa0352874deee4899204a';
  policy constant jsonb := '{"kind":"fixed_exclusive_end","timezone":"Europe/Minsk","end_exclusive":"2027-04-30T21:00:00.000Z"}';
  bank_meta constant jsonb := '{"slot_role":"installment_bank","site_button_variant":"installment","zg27":{"policy_version":"zg27-v1","bank":true},"bank_installment":{"rr_runtime":{"enabled":true,"provider":"rr"}}}';
  insertion constant text := '<a class="button" style="background:transparent!important;color:var(--accent)!important;border-color:var(--accent)!important" href="#zg27-bank" data-lovable-action="open-zg27-bank">Банковская рассрочка<span class="arrow" aria-hidden="true"></span></a><p class="caption">Заявка на банковскую рассрочку</p>';
  anchor_pattern constant text := '(<a class="button" href="#zg27-payment" data-lovable-action="open-zg27-payment">.*?</a>[[:space:]]*(<p class="caption">[^<]*</p>|<div class="row">[[:space:]]*<p class="caption">[^<]*</p>[[:space:]]*</div>))';
  p record;
  b jsonb;
  before_offers jsonb;
  before_tariffs jsonb;
  before_pages jsonb;
  page_blocks jsonb;
  code text;
  stripped text;
  expected_after text;
  active_md5 text;
  changed_pages integer := 0;
  inserted_offers integer := 0;
  banks_before integer;
  pages_with_bank integer := 0;
  html_count integer;
  bank_count integer;
  n integer;
  row_count integer;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock(hashtextextended('zg27-bank-config-v2', 0));
  -- Lock both parent rows and their current offers before checking any baseline.
  -- The tariff FK also serializes insertion of another offer for these tariffs.
  PERFORM 1 FROM public.tariffs WHERE id IN (first_tariff, repeat_tariff) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.tariff_offers WHERE tariff_id IN (first_tariff, repeat_tariff) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.site_pages WHERE id IN ('164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d', 'd0da405e-0fab-4f52-bbc8-ed30b15317e9') ORDER BY id FOR UPDATE;
  IF (SELECT count(*) FROM public.tariffs WHERE id IN (first_tariff, repeat_tariff)
      AND product_id = product AND is_active IS TRUE AND meta->'course_access' = policy) <> 2
  THEN RAISE EXCEPTION 'zg27_bank_current_tariff_policy_mismatch'; END IF;

  SELECT jsonb_agg(to_jsonb(t) ORDER BY id) INTO before_tariffs
    FROM public.tariffs t WHERE id IN (first_tariff, repeat_tariff);
  SELECT jsonb_agg(to_jsonb(o) ORDER BY id) INTO before_offers
    FROM public.tariff_offers o WHERE tariff_id IN (first_tariff, repeat_tariff) AND offer_type <> 'bank_installment';
  -- Freeze the eight active non-bank offers, including both invoice scenarios.
  -- Full metadata is compared through a digest, not duplicated in this file.
  SELECT md5(coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'tariff_id', tariff_id, 'offer_type', offer_type, 'payment_method', payment_method,
    'amount', amount, 'is_active', is_active, 'button_label', button_label, 'sort_order', sort_order, 'meta', meta
  ) ORDER BY id), '[]'::jsonb)::text) INTO active_md5
    FROM public.tariff_offers WHERE tariff_id IN (first_tariff, repeat_tariff)
      AND is_active IS TRUE AND offer_type <> 'bank_installment';
  IF active_md5 IS DISTINCT FROM expected_active_md5
    OR (SELECT count(*) FROM public.tariff_offers WHERE tariff_id IN (first_tariff, repeat_tariff) AND is_active IS TRUE AND offer_type = 'pay_now') <> 6
    OR (SELECT count(*) FROM public.tariff_offers WHERE tariff_id IN (first_tariff, repeat_tariff) AND is_active IS TRUE AND offer_type = 'invoice') <> 2
  THEN RAISE EXCEPTION 'zg27_bank_current_eight_baseline_mismatch'; END IF;
  FOR p IN SELECT * FROM (VALUES
    ('2fd031d9-f94e-4dac-991a-4e11bc7d0bbb'::uuid, 1), ('1e3b02c3-3a67-4505-b399-5de565cff20c'::uuid, 2),
    ('834a032c-09ae-47a8-b75b-8a828dad3547'::uuid, 3), ('3a85b4bc-d479-4aa5-bf34-d66625610315'::uuid, 1),
    ('8f03fa98-67a0-45a8-aeed-bebef555bf07'::uuid, 2), ('f94cb0b9-b98d-4162-b0b6-ca17e3d5841a'::uuid, 3)
  ) v(id, cycles) LOOP
    IF NOT EXISTS (SELECT 1 FROM public.tariff_offers WHERE id = p.id AND installment_count = p.cycles
      AND installment_interval_days = 30 AND first_payment_delay_days = 0)
    THEN RAISE EXCEPTION 'zg27_bank_current_card_schedule_mismatch'; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.tariff_offers WHERE tariff_id IN (first_tariff, repeat_tariff)
    AND (offer_type = 'bank_installment' OR meta->>'slot_role' = 'installment_bank')
    AND id NOT IN ('96af3364-c10d-4215-a305-9ec8fb683101', '96af3364-c10d-4215-a305-9ec8fb683102'))
  THEN RAISE EXCEPTION 'zg27_bank_current_offer_conflict'; END IF;
  SELECT count(*) INTO banks_before FROM public.tariff_offers
    WHERE tariff_id IN (first_tariff, repeat_tariff) AND offer_type = 'bank_installment';
  IF banks_before NOT IN (0, 2) THEN RAISE EXCEPTION 'zg27_bank_current_partial_bank_state'; END IF;

  SELECT jsonb_agg(jsonb_build_object('id', id, 'slug', slug, 'status', status, 'blocks', blocks) ORDER BY id)
    INTO before_pages FROM public.site_pages
    WHERE id IN ('164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d', 'd0da405e-0fab-4f52-bbc8-ed30b15317e9');
  -- Validate both current page identities and HTML before inserting either offer.
  FOR p IN SELECT * FROM (VALUES
    ('164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d'::uuid, '1zg27', '53903fbf-f263-439e-8492-6de7aafd2d7b', 'f51c7395495d0dba3d90f75ba2612de0', 'repeat', 'zg27povtor'),
    ('d0da405e-0fab-4f52-bbc8-ed30b15317e9'::uuid, '2zg27', 'b017345e-14fd-498b-b8e4-4bd12bae2d9f', 'a7d3a66d3d80180bf7f8b01306597387', 'first', 'zg27pervoe')
  ) v(id, slug, html_id, baseline_md5, tier, internal_slug) LOOP
    SELECT s.blocks INTO page_blocks FROM public.site_pages s WHERE s.id = p.id AND s.slug = p.slug AND s.status = 'published';
    IF NOT FOUND OR jsonb_typeof(page_blocks) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'zg27_bank_current_page_missing'; END IF;
    IF (SELECT count(*) FROM jsonb_array_elements(page_blocks) x WHERE x->>'type' = 'html') <> 1
      OR (SELECT count(*) FROM jsonb_array_elements(page_blocks) x WHERE x->>'type' = 'html' AND x->>'id' = p.html_id) <> 1
      OR (SELECT count(*) FROM jsonb_array_elements(page_blocks) x WHERE x->>'type' = 'zg27_checkout') <> 1
      OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(page_blocks) x WHERE x->>'type' = 'zg27_checkout'
        AND x->'content' = jsonb_build_object('product_id', product, 'tier', p.tier, 'page_slug', p.internal_slug,
          'section_id', 'zg27-payment', 'policy_version', 'zg27-v1'))
    THEN RAISE EXCEPTION 'zg27_bank_current_page_structure_mismatch'; END IF;
    SELECT x#>>'{content,code}' INTO code FROM jsonb_array_elements(page_blocks) x WHERE x->>'type' = 'html';
    stripped := replace(code, insertion, '');
    expected_after := regexp_replace(stripped, anchor_pattern, '\1'||insertion, 'g');
    SELECT count(*) INTO bank_count FROM regexp_matches(code, 'data-lovable-action="open-zg27-bank"', 'g');
    IF md5(stripped) IS DISTINCT FROM p.baseline_md5 OR bank_count NOT IN (0, 2)
      OR (bank_count = 2 AND stripped = code)
      OR (bank_count = 2 AND code IS DISTINCT FROM expected_after)
      OR (SELECT count(*) FROM regexp_matches(stripped, 'data-lovable-action="open-zg27-payment"', 'g')) <> 2
    THEN RAISE EXCEPTION 'zg27_bank_current_html_drift'; END IF;
    IF bank_count = 2 THEN pages_with_bank := pages_with_bank + 1; END IF;
  END LOOP;
  IF pages_with_bank NOT IN (0, 2) OR pages_with_bank <> banks_before
  THEN RAISE EXCEPTION 'zg27_bank_current_partial_page_state'; END IF;

  FOR p IN SELECT * FROM (VALUES
    ('96af3364-c10d-4215-a305-9ec8fb683101'::uuid, first_tariff, 1290::numeric),
    ('96af3364-c10d-4215-a305-9ec8fb683102'::uuid, repeat_tariff, 890::numeric)
  ) v(id, tariff_id, amount) LOOP
    INSERT INTO public.tariff_offers(id, tariff_id, offer_type, payment_method, amount, is_active, button_label, sort_order, meta)
      VALUES (p.id, p.tariff_id, 'bank_installment', 'full_payment', p.amount, true, 'Банковская рассрочка', 20, bank_meta)
      ON CONFLICT (id) DO NOTHING;
    GET DIAGNOSTICS row_count = ROW_COUNT; inserted_offers := inserted_offers + row_count;
    IF NOT EXISTS (SELECT 1 FROM public.tariff_offers WHERE id = p.id AND tariff_id = p.tariff_id
      AND offer_type = 'bank_installment' AND payment_method = 'full_payment' AND amount = p.amount
      AND is_active IS TRUE AND button_label = 'Банковская рассрочка' AND sort_order = 20 AND meta = bank_meta)
    THEN RAISE EXCEPTION 'zg27_bank_current_offer_drift'; END IF;
  END LOOP;
  FOR p IN SELECT * FROM (VALUES
    ('164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d'::uuid, '1zg27'),
    ('d0da405e-0fab-4f52-bbc8-ed30b15317e9'::uuid, '2zg27')
  ) v(id, slug) LOOP
    SELECT s.blocks INTO page_blocks FROM public.site_pages s WHERE s.id = p.id AND s.slug = p.slug;
    n := 0;
    FOR b IN SELECT value FROM jsonb_array_elements(page_blocks) LOOP
      IF b->>'type' = 'html' THEN
        code := b#>>'{content,code}';
        IF position(insertion IN code) = 0 THEN
          code := regexp_replace(code, anchor_pattern, '\1'||insertion, 'g');
          IF (SELECT count(*) FROM regexp_matches(code, 'data-lovable-action="open-zg27-bank"', 'g')) <> 2
          THEN RAISE EXCEPTION 'zg27_bank_current_cta_count'; END IF;
          page_blocks := jsonb_set(page_blocks, ARRAY[n::text], jsonb_set(b, '{content,code}', to_jsonb(code)));
        END IF;
      END IF;
      n := n + 1;
    END LOOP;
    UPDATE public.site_pages s SET blocks = page_blocks WHERE s.id = p.id AND s.blocks IS DISTINCT FROM page_blocks;
    GET DIAGNOSTICS row_count = ROW_COUNT; changed_pages := changed_pages + row_count;
  END LOOP;
  IF inserted_offers <> 2 - banks_before OR changed_pages <> 2 - pages_with_bank
  THEN RAISE EXCEPTION 'zg27_bank_current_rowcount'; END IF;
  IF before_offers IS DISTINCT FROM (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM public.tariff_offers o
      WHERE tariff_id IN (first_tariff, repeat_tariff) AND offer_type <> 'bank_installment')
    OR before_tariffs IS DISTINCT FROM (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM public.tariffs t WHERE id IN (first_tariff, repeat_tariff))
  THEN RAISE EXCEPTION 'zg27_bank_current_existing_configuration_mutated'; END IF;
  -- Removing exactly our insertion must recover all original blocks, not just HTML.
  IF before_pages IS DISTINCT FROM (SELECT jsonb_agg(jsonb_build_object('id', s.id, 'slug', s.slug, 'status', s.status,
    'blocks', (SELECT jsonb_agg(CASE WHEN x->>'type' = 'html' THEN jsonb_set(x, '{content,code}',
      to_jsonb(CASE WHEN pages_with_bank = 0 THEN replace(x#>>'{content,code}', insertion, '') ELSE x#>>'{content,code}' END)) ELSE x END ORDER BY ord)
      FROM jsonb_array_elements(s.blocks) WITH ORDINALITY AS elements(x, ord))) ORDER BY s.id)
    FROM public.site_pages s WHERE s.id IN ('164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d', 'd0da405e-0fab-4f52-bbc8-ed30b15317e9'))
  THEN RAISE EXCEPTION 'zg27_bank_current_unrelated_page_change'; END IF;
END $bank_current$;
