import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const { PGlite } = await import(process.env.PGLITE_MODULE_PATH || '@electric-sql/pglite');
const raw = readFileSync(new URL('../../supabase/migrations/20261205095528_zg27_bank_current_pages.sql', import.meta.url), 'utf8');
const rawPreflight = readFileSync(new URL('../../scripts/sql/zg27_bank_current_preflight.sql', import.meta.url), 'utf8');
const readback = readFileSync(new URL('../../scripts/sql/zg27_bank_current_readback.sql', import.meta.url), 'utf8');
const first = 'd0fce8c6-473a-49a1-978f-1069d0f012bc', repeat = '08059eb1-748a-4ad6-8283-e6f1efa2f40f';
const product = 'e71c0dbb-baf2-4b6c-a950-bf0f728708af';
const bankIds = ['96af3364-c10d-4215-a305-9ec8fb683101', '96af3364-c10d-4215-a305-9ec8fb683102'];
const pages = [
  ['164a1f0b-eb1e-4917-b2aa-73dbdbc21e6d', '1zg27', '53903fbf-f263-439e-8492-6de7aafd2d7b', 'repeat', 'zg27povtor'],
  ['d0da405e-0fab-4f52-bbc8-ed30b15317e9', '2zg27', 'b017345e-14fd-498b-b8e4-4bd12bae2d9f', 'first', 'zg27pervoe'],
];
const cardIds = [
  ['2fd031d9-f94e-4dac-991a-4e11bc7d0bbb', '1e3b02c3-3a67-4505-b399-5de565cff20c', '834a032c-09ae-47a8-b75b-8a828dad3547'],
  ['3a85b4bc-d479-4aa5-bf34-d66625610315', '8f03fa98-67a0-45a8-aeed-bebef555bf07', 'f94cb0b9-b98d-4162-b0b6-ca17e3d5841a'],
];
const invoiceIds = ['21f83180-a650-4bed-b78e-8977ed5b4b11', '2dacc3c1-9e80-5d16-a960-2330d7e0aeec'];
const policy = { kind: 'fixed_exclusive_end', timezone: 'Europe/Minsk', end_exclusive: '2027-04-30T21:00:00.000Z' };
const code = '<main><a class="button" href="#zg27-payment" data-lovable-action="open-zg27-payment">Join<span class="arrow" aria-hidden="true"></span></a><p class="caption">Card subscription</p><p>Keep this design</p><a class="button" href="#zg27-payment" data-lovable-action="open-zg27-payment">Join again</a><div class="row"><p class="caption">Card subscription</p></div></main>';
const fingerprintSql = `SELECT md5(coalesce(jsonb_agg(jsonb_build_object('id',id,'tariff_id',tariff_id,'offer_type',offer_type,'payment_method',payment_method,'amount',amount,'is_active',is_active,'button_label',button_label,'sort_order',sort_order,'meta',meta) ORDER BY id),'[]'::jsonb)::text) AS value FROM tariff_offers WHERE is_active IS TRUE AND offer_type<>'bank_installment' AND tariff_id IN('${first}','${repeat}')`;
const slotGuard = readFileSync(new URL('../../supabase/migrations/20260715204954_e793d3a4-03fe-4772-95cc-6e6d0c284e5e.sql', import.meta.url), 'utf8');
const slotIndex = readFileSync(new URL('../../supabase/migrations/20260715203616_212c990b-c303-48f5-9570-25ee19794a4d.sql', import.meta.url), 'utf8').match(/CREATE UNIQUE INDEX tariff_offers_slot_role_per_tariff_uidx[\s\S]*?;/)[0];
async function fixture() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE products_v2(id uuid PRIMARY KEY);
    INSERT INTO products_v2 VALUES('${product}');
    CREATE TABLE tariffs(id uuid PRIMARY KEY,product_id uuid REFERENCES products_v2(id),is_active boolean,meta jsonb);
    CREATE TABLE tariff_offers(id uuid PRIMARY KEY,tariff_id uuid REFERENCES tariffs(id),is_active boolean,offer_type text,payment_method text,amount numeric(10,2),button_label text,sort_order integer,meta jsonb,installment_count integer DEFAULT 1,installment_interval_days integer DEFAULT 30,first_payment_delay_days integer DEFAULT 0);
    CREATE TABLE site_pages(id uuid PRIMARY KEY,slug text,status text,blocks jsonb);
    CREATE TABLE untouched_business_rows(kind text,proof jsonb);
    INSERT INTO untouched_business_rows VALUES('orders','{"status":"paid"}'),('payments','{"status":"succeeded"}'),('access','{"end":"2027-04-30T21:00:00.000Z"}');`);
  for (const [i, tariff] of [first, repeat].entries()) {
    await db.query('INSERT INTO tariffs VALUES($1,$2,true,$3)', [tariff, product, { course_access: policy, keep: i }]);
    for (let cycles = 1; cycles <= 3; cycles++) {
      await db.query('INSERT INTO tariff_offers(id,tariff_id,is_active,offer_type,payment_method,amount,button_label,sort_order,meta,installment_count) VALUES($1,$2,true,$3,$4,$5,$6,0,$7,$8)',
        [cardIds[i][cycles - 1], tariff, 'pay_now', cycles === 1 ? 'full_payment' : 'internal_installment', i ? 890 : 1290, 'Keep card', { slot_role: `button_${i === 0 && cycles > 1 ? cycles + 3 : cycles}`, site_button_variant: cycles === 1 ? 'primary' : cycles === 2 ? 'outline' : 'installment', zg27: { cycles, tier: i ? 'repeat' : 'first', policy_version: 'zg27-v1' }, ...(cycles > 1 ? { installment: { max_months: cycles, interval_days: 30, first_payment_delay_days: 0, rounding_mode: 'last_payment_remainder' } } : {}) }, cycles]);
    }
    await db.query('INSERT INTO tariff_offers(id,tariff_id,is_active,offer_type,payment_method,amount,button_label,sort_order,meta) VALUES($1,$2,true,$3,$4,$5,$6,0,$7)',
      [invoiceIds[i], tariff, 'invoice', 'bank_transfer', i ? 890 : 1290, 'Keep invoice', { slot_role: 'button_4', site_button_variant: 'legal_entity', document_scenarios: [{ payer_type: 'legal_entity', template_id: 'synthetic-only', is_enabled: true }, { payer_type: 'entrepreneur', template_id: 'synthetic-ip', is_enabled: true }] }]);
  }
  for (const [id, slug, htmlId, tier, internalSlug] of pages) {
    await db.query('INSERT INTO site_pages VALUES($1,$2,$3,$4)', [id, slug, 'published', [
      { id: htmlId, type: 'html', content: { code }, untouched: true },
      { id: 'checkout-' + tier, type: 'zg27_checkout', content: { product_id: product, tier, page_slug: internalSlug, section_id: 'zg27-payment', policy_version: 'zg27-v1' } },
      { id: 'footer', type: 'footer', content: { keep: 'legal documents' } },
    ]]);
  }
  await db.exec(slotIndex + slotGuard);
  const digest = (await db.query(fingerprintSql)).rows[0].value;
  let sql = raw.replace("expected_active_md5 constant text := '649c3cae8edfa0352874deee4899204a'", `expected_active_md5 constant text := '${digest}'`);
  let preflight = rawPreflight.replace('649c3cae8edfa0352874deee4899204a', digest);
  assert.notEqual(sql, raw, 'Only the frozen live fingerprint is replaced for the synthetic baseline');
  const hash = createHash('md5').update(code).digest('hex');
  for (const live of ['f51c7395495d0dba3d90f75ba2612de0', 'a7d3a66d3d80180bf7f8b01306597387']) {
    sql = sql.replace(live, hash); preflight = preflight.replace(live, hash);
  }
  return { db, sql, preflight };
}
const snapshot = async db => (await db.query(`SELECT jsonb_build_object(
  'offers',(SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM tariff_offers o),
  'tariffs',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM tariffs t),
  'pages',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM site_pages p),
  'business',(SELECT jsonb_agg(to_jsonb(b) ORDER BY kind) FROM untouched_business_rows b)) value`)).rows[0].value;
let passed = 0;
assert.ok(!/^\s*(BEGIN|COMMIT);/m.test(raw), 'Managed executor owns transaction');
{
  const { db, sql, preflight } = await fixture();
  // Unrelated inactive offers remain byte-identical and are not counted as active baseline.
  await db.query("INSERT INTO tariff_offers VALUES('00000000-0000-4000-8000-000000000099',$1,false,'invoice','bank_transfer',777,'Inactive',0,'{\"keep\":true}',7,11,3)", [first]);
  const before = await snapshot(db);
  assert.deepEqual((await db.query(preflight)).rows.map(x => [x.release_ready, x.expected_offer_inserts, x.expected_page_updates]), [[true, 2, 2]]);
  await db.exec(sql);
  const after = await snapshot(db);
  assert.equal(after.offers.length, 11); assert.deepEqual(after.offers.filter(o => o.offer_type !== 'bank_installment'), before.offers); passed++;
  assert.deepEqual(after.tariffs, before.tariffs); assert.deepEqual(after.business, before.business); passed++;
  const banks = after.offers.filter(o => o.offer_type === 'bank_installment');
  assert.deepEqual(banks.map(o => Number(o.amount)).sort((a, b) => a - b), [890, 1290]);
  assert.ok(banks.every(o => o.is_active && o.payment_method === 'full_payment' && o.meta.bank_installment.rr_runtime.enabled && o.meta.bank_installment.rr_runtime.provider === 'rr')); passed++;
  for (const page of after.pages) {
    const old = before.pages.find(p => p.id === page.id); const html = page.blocks[0].content.code;
    assert.equal((html.match(/data-lovable-action="open-zg27-bank"/g) || []).length, 2);
    assert.equal((html.match(/data-lovable-action="open-zg27-payment"/g) || []).length, 2);
    const insertion = raw.match(/insertion constant text := '([^']+)';/)[1];
    assert.equal(html.split(insertion).join(''), code); assert.deepEqual(page.blocks.slice(1), old.blocks.slice(1));
    assert.equal(page.blocks[0].untouched, true);
  } passed++;
  assert.deepEqual((await db.query(preflight)).rows.map(x => [x.release_ready, x.expected_offer_inserts, x.expected_page_updates]), [[true, 0, 0]]);
  const result = await db.exec(readback);
  assert.equal(Number(result[0].rows[0].active_bank_offers), 2);
  assert.equal(Number(result[0].rows[0].active_pay_now), 6);
  assert.equal(Number(result[0].rows[0].active_invoice), 2);
  assert.ok(result[1].rows.every(p => Number(p.bank_cta) === 2 && Number(p.payment_cta) === 2));
  await db.exec(sql); assert.deepEqual(await snapshot(db), after); passed++;
  await db.close();
}
const mutations = {
  missing_invoice: db => db.query('DELETE FROM tariff_offers WHERE id=$1', [invoiceIds[0]]),
  changed_invoice_scenarios: db => db.query("UPDATE tariff_offers SET meta=jsonb_set(meta,'{document_scenarios}','[]') WHERE id=$1", [invoiceIds[1]]),
  changed_card_schedule: db => db.query('UPDATE tariff_offers SET installment_count=99 WHERE id=$1', [cardIds[0][1]]),
  changed_price: db => db.query('UPDATE tariff_offers SET amount=900 WHERE id=$1', [cardIds[1][1]]),
  changed_policy: db => db.query("UPDATE tariffs SET meta=jsonb_set(meta,'{course_access,end_exclusive}','\"2028-01-01\"') WHERE id=$1", [first]),
  stale_slug: db => db.exec("UPDATE site_pages SET slug='zg27povtor' WHERE slug='1zg27'"),
  wrong_tier: db => db.exec("UPDATE site_pages SET blocks=jsonb_set(blocks,'{1,content,tier}','\"first\"') WHERE slug='1zg27'"),
  wrong_html_id: db => db.exec("UPDATE site_pages SET blocks=jsonb_set(blocks,'{0,id}','\"unexpected\"') WHERE slug='1zg27'"),
  html_drift: db => db.exec("UPDATE site_pages SET blocks=jsonb_set(blocks,'{0,content,code}','\"changed\"') WHERE slug='2zg27'"),
  unexpected_slot: db => db.query("INSERT INTO tariff_offers VALUES('00000000-0000-4000-8000-000000000098',$1,false,'lead','full_payment',1,'Unexpected',0,'{\"slot_role\":\"installment_bank\"}',1,30,0)", [first]),
};
for (const [name, mutate] of Object.entries(mutations)) {
  const { db, sql, preflight } = await fixture(); await mutate(db); const before = await snapshot(db);
  assert.equal((await db.query(preflight)).rows[0].release_ready, false, `${name}: preflight must fail closed`);
  await assert.rejects(db.exec(sql), /zg27_bank_current_/i, name);
  assert.deepEqual(await snapshot(db), before, `${name}: entire DO statement must roll back`); passed++;
  await db.close();
}
{
  const { db, sql } = await fixture();
  // Reach the write phase, then fail CTA replacement: bank INSERTs must roll back too.
  const malformed = code.replaceAll('class="caption"', 'class="different-caption"');
  await db.query("UPDATE site_pages SET blocks=jsonb_set(blocks,'{0,content,code}',$1::jsonb)", [JSON.stringify(malformed)]);
  const originalHash = createHash('md5').update(code).digest('hex');
  const malformedHash = createHash('md5').update(malformed).digest('hex');
  const lateSql = sql.replaceAll(originalHash, malformedHash);
  const before = await snapshot(db);
  await assert.rejects(db.exec(lateSql), /zg27_bank_current_cta_count/);
  assert.deepEqual(await snapshot(db), before, 'Late failure rolls back offers and pages together'); passed++;
  await db.close();
}
for (const name of ['bank_metadata_drift', 'partial_bank', 'partial_page', 'moved_cta', 'doubled_cta']) {
  const { db, sql, preflight } = await fixture(); await db.exec(sql);
  if (name === 'bank_metadata_drift') await db.query("UPDATE tariff_offers SET meta=jsonb_set(meta,'{bank_installment,rr_runtime,provider}','\"other\"') WHERE id=$1", [bankIds[0]]);
  if (name === 'partial_bank') await db.query('DELETE FROM tariff_offers WHERE id=$1', [bankIds[1]]);
  if (name === 'partial_page') await db.query("UPDATE site_pages SET blocks=jsonb_set(blocks,'{0,content,code}',$1::jsonb) WHERE slug='1zg27'", [JSON.stringify(code)]);
  if (name === 'moved_cta' || name === 'doubled_cta') {
    const insertion = raw.match(/insertion constant text := '([^']+)';/)[1];
    const moved = name === 'moved_cta' ? code.replace('</main>', insertion.repeat(2) + '</main>')
      : code.replace('Card subscription</p>', 'Card subscription</p>' + insertion.repeat(2));
    await db.query("UPDATE site_pages SET blocks=jsonb_set(blocks,'{0,content,code}',$1::jsonb) WHERE slug='1zg27'", [JSON.stringify(moved)]);
  }
  assert.equal((await db.query(preflight)).rows[0].release_ready, false, `${name}: replay preflight must fail closed`);
  const before = await snapshot(db); await assert.rejects(db.exec(sql), /zg27_bank_current_/i, name);
  assert.deepEqual(await snapshot(db), before); passed++;
  await db.close();
}
console.log(`ZG27 current bank SQL ${passed} PASS: eight active offers, invoice/inactive preservation, four CTA, replay, drift/partial/late-write rollback`);
