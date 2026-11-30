import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { RULE_FAMILIES, FAMILY_TARGETS, CLUB_PRODUCT, IDEOLOGY_PRODUCT, BUSINESS_TARIFF, IDEOLOGY_TARIFF,
  equivalentRules, currentClubSource } from './equivalent-club-rule.ts';
import { syncSecondaryProductAccessForUser } from './product-access-grants.ts';
const end = '2099-01-01T00:00:00.000Z';
function rule(family = 0, index = 0) { return { id: RULE_FAMILIES[family][index], product_id: index === 2 ? IDEOLOGY_PRODUCT : CLUB_PRODUCT,
  tariff_id: index === 0 ? BUSINESS_TARIFF : index === 1 ? IDEOLOGY_TARIFF : null, duration_days: null,
  is_active: true, grant_target_type: 'product_access', scope: 'tariff' as const,
  conditions: { condition_type: 'prior_purchase', match_mode: 'per_product', rule_purpose: 'bonus',
    target_product_ids: [...FAMILY_TARGETS[family]], required_product_ids: [...FAMILY_TARGETS[family]] } }; }
for (let family = 0; family < RULE_FAMILIES.length; family++) for (let from = 0; from < RULE_FAMILIES[family].length; from++) {
  for (let to = 0; to < RULE_FAMILIES[family].length; to++) if (from !== to) Deno.test(`canonical family ${family}: ${from} -> ${to}`, () => {
    const next = rule(family, to); next.conditions.target_product_ids.reverse();
    assertEquals(equivalentRules(rule(family, from), next, FAMILY_TARGETS[family][0]), true);
  });
}
for (const mutate of [
  (r: any) => r.conditions.target_product_ids.push('unapproved'),
  (r: any) => r.conditions.required_product_ids.pop(), (r: any) => r.conditions.extra = true,
  (r: any) => r.duration_days = 30, (r: any) => r.is_active = false,
  (r: any) => r.tariff_id = BUSINESS_TARIFF, (r: any) => r.product_id = 'foreign',
]) Deno.test(`changed configuration fails closed: ${mutate}`, () => {
  const next = rule(0, 1); mutate(next);
  assertEquals(equivalentRules(rule(), next, FAMILY_TARGETS[0][0]), false);
});
function fixture({ status = 'active', expires = '2027-05-28T12:00:00.000Z' as string | null,
  meta = {} as Record<string, any>, source = {} as Record<string, any>, paid = true, cas = true, anotherPurchase = false, purchaseSnapshot = {} as Record<string, any> } = {}) {
  const old = rule(), next = rule(0, 1), target = FAMILY_TARGETS[0][8];
  const existing = { id: 'ent', user_id: 'user', product_id: target, status, expires_at: expires, meta: { source_rule_id: old.id,
    scope_resolution_mode: 'full_tariff_scope', historical_purchase_type: 'base_tariff_purchase',
    historical_module_product_ids: [], retained: { restriction: 'keep' }, ...meta }, profile_id: 'profile' };
  const src = { id: 'source', user_id: 'user', profile_id: 'profile', product_id: CLUB_PRODUCT,
    tariff_id: IDEOLOGY_TARIFF, is_trial: false, status: 'active', access_start_at: '2020-01-01T00:00:00Z', access_end_at: end, ...source };
  const order = { status: 'paid', id: 'purchase', user_id: 'user', profile_id: 'profile', product_id: target, tariff_id: null,
    purchase_snapshot: { historical_purchase_type: 'base_tariff_purchase', ...purchaseSnapshot }, meta: {} };
  const writes: any[] = []; const ledger: any[] = [];
  const tables: Record<string, any[]> = { access_rules: [old,next], subscriptions_v2: [src],
    products_v2: [{ id: target, code: 'fixture' }], entitlements: [existing], profiles: [{ id: 'profile', user_id: 'user' }],
    orders_v2: paid ? [...(anotherPurchase ? [{...order,id:'other-purchase'}] : []),order] : [], payments_v2: [] };
  const client = { from(table: string) {
    let rows = tables[table] || [], mode = 'read', payload: any;
    const q: any = { select() { return q; }, eq(key: string, val: any) { if (mode === 'read') rows = rows.filter(r => r[key] === val); return q; },
      in(key: string, vals: any[]) { rows = rows.filter(r => vals.includes(r[key])); return q; },
      not() { return q; }, neq(key: string, val: any) { rows = rows.filter(r => r[key] !== val); return q; },
      contains() { rows = []; return q; }, order() { return q; }, range() { return q; }, is() { return q; }, or() { return q; },
      update(row: any) { mode = 'write'; payload = row; return q; },
      insert(row: any) { ledger.push(row); return q; }, single() { return Promise.resolve({ data: { id: 'ledger' }, error: null }); },
      maybeSingle() { return Promise.resolve({ data: rows[0], error: null }); },
      then(resolve: any) { if (mode === 'write') { if (cas) { writes.push(payload); Object.assign(existing, payload); } return resolve({ data: cas ? [{ id: 'ent' }] : [], error: null }); }
        return resolve({ data: rows, error: null }); } };
    return q;
  } };
  const prior = { match_type: 'direct' as const, order_id: 'purchase', historical_purchase_type: 'base_tariff_purchase', historical_tariff_id: null, historical_module_product_ids: [] };
  return { writes, ledger, existing, run: (dryRun = false) => syncSecondaryProductAccessForUser(client as never, {
    userId: 'user', profileId: 'profile', sourceProductId: CLUB_PRODUCT, sourceTariffId: IDEOLOGY_TARIFF,
    sourceSubscription: { id: 'source', access_end_at: end }, rules: [next],
    priorPurchaseCache: new Map([['user', new Map([[target, prior]])]]),
    ctx: { sourceEventType: 'cron', sourceSubjectType: 'cron_job', sourceEventKeyPrefix: 'fixture', dryRun },
  }) };
}
for (const expires of ['2027-05-28T12:00:00.000Z','2199-01-01T00:00:00.000Z',null]) Deno.test(`integration preserves window and scope ${expires}`, async () => {
  const db = fixture({ expires }); const a = await db.run(); const changed = a.filter(x => x.outcome === 'transitioned');
  assertEquals(changed.length, 1); assertEquals(db.writes.length, 1);
  assertEquals(db.writes[0].expires_at, expires === null || expires.startsWith('2199') ? expires : end);
  assertEquals(db.writes[0].meta.retained, db.existing.meta.retained);
  assertEquals(db.writes[0].meta.scope_resolution_mode, db.existing.meta.scope_resolution_mode);
  assertEquals(db.writes[0].meta.previous_source_rule_id, RULE_FAMILIES[0][0]);
  assertEquals(db.writes[0].meta.equivalent_rule_lineage_history[0].source_rule_id, RULE_FAMILIES[0][0]);
  assertEquals(db.writes[0].meta.source_rule_id, RULE_FAMILIES[0][1]);
});
Deno.test('dry-run classifies transition without entitlement or ledger writes', async () => {
  const db = fixture(); const a = await db.run(true);
  assertEquals(a.filter(x => x.outcome === 'transitioned').length, 1); assertEquals(db.writes, []); assertEquals(db.ledger, []);
});
for (const options of [ { status: 'revoked' }, { meta: { source_type: 'manual' } }, { meta: { manual_override: true } },
  { meta: { access_restrictions: ['one lesson'] } }, { meta: { scope_resolution_mode: 'module_scope_only' } },
  { source: { user_id: 'foreign' } }, { source: { access_start_at: '2199-01-01T00:00:00Z' } },
  { source: { status: 'superseded' } }, { source: { is_trial: true } }, { source: { access_end_at: null } },
  { paid: false } ]) Deno.test(`integration protects disallowed transition ${JSON.stringify(options)}`, async () => {
    const db = fixture(options); const a = await db.run();
    assertEquals(a.some(x => x.outcome === 'transitioned'), false); assertEquals(db.writes, []);
  });
Deno.test('concurrent change fails instead of reporting a transition', async () => {
  const db = fixture({ cas: false }); const a = await db.run(); assertEquals(db.writes, []);
  assertEquals(a.filter(x => x.outcome === 'failed').length, 1);
});
Deno.test('bonus source requires canonical origin and exact current identity', () => {
  const p = { userId: 'user', productId: CLUB_PRODUCT, tariffId: IDEOLOGY_TARIFF, sourceId: 'bonus', end, kind: 'entitlement_source' as const };
  const source = { id: 'bonus', user_id: 'user', product_id: CLUB_PRODUCT, tariff_id: IDEOLOGY_TARIFF,
    source_type: 'bonus', status: 'active', starts_at: '2020-01-01Z', expires_at: end, meta: { origin: 'upsert_club_bonus_entitlement_source' } };
  assertEquals(currentClubSource(source, p), true);
  assertEquals(currentClubSource({ ...source, meta: { origin: 'unapproved' } }, p), false);
});

Deno.test('successive transitions retain every previously confirmed source', async () => {
  const previous = { source_rule_id: RULE_FAMILIES[0][1], business_subscription_id: 'longer-older-source' };
  const db = fixture({ meta: { equivalent_rule_lineage_history: [previous] } });
  const actions = await db.run(); assertEquals(actions.some(x => x.outcome === 'transitioned'), true);
  assertEquals(db.writes[0].meta.equivalent_rule_lineage_history.length, 2);
  assertEquals(db.writes[0].meta.equivalent_rule_lineage_history[0], previous);
});

Deno.test('replaying an unlimited transitioned right never converts infinity to a finite end', async () => {
  const db = fixture({ expires: null }); await db.run();
  const again = await db.run();
  assertEquals(db.writes.length,1); assertEquals(db.existing.expires_at,null);
  assertEquals(again.some(x => x.outcome === 'transitioned'),false);
});
Deno.test('replaying a longer transitioned right cannot shorten its window', async () => {
  const db = fixture({ expires: '2199-01-01T00:00:00.000Z' }); await db.run(); await db.run();
  assertEquals(db.writes.length,1); assertEquals(db.existing.expires_at,'2199-01-01T00:00:00.000Z');
});
Deno.test('an expired equivalent right reactivates only with the verified current source', async () => {
  const db = fixture({ status: 'expired', expires: '2020-01-01T00:00:00.000Z' });
  const result = await db.run(); assertEquals(result.some(x => x.outcome === 'transitioned'),true);
  assertEquals(db.existing.status,'active'); assertEquals(db.existing.expires_at,end);
});
for (const extra of [{manual_override:true},{access_restrictions:['only one lesson']}]) Deno.test(`same-rule replay preserves manual restriction ${JSON.stringify(extra)}`, async () => {
  const db = fixture({meta:{source_rule_id:RULE_FAMILIES[0][1],...extra}}); await db.run(); assertEquals(db.writes,[]);
});
Deno.test('same-rule replay cannot reactivate an explicitly revoked right', async () => {
  const db=fixture({status:'revoked',meta:{source_rule_id:RULE_FAMILIES[0][1]}});await db.run();assertEquals(db.writes,[]);
});

Deno.test('multiple purchases do not change the selected evidence order', async () => {
  const db = fixture({anotherPurchase:true}); const a = await db.run();
  assertEquals(a.some(x => x.outcome === 'transitioned'),true);
  assertEquals(db.writes[0].meta.rule_transition.purchase_order_id,'purchase');
});
Deno.test('changed purchase composition between cache and write fails closed', async () => {
  const db = fixture({purchaseSnapshot:{historical_purchase_type:'module_only_standalone',module_list_mapped:['different-module']}});
  const a=await db.run();assertEquals(a.some(x=>x.outcome==='transitioned'),false);assertEquals(db.writes,[]);
});
Deno.test('source end equality compares instants, not PostgreSQL timestamp formatting', () => {
  const p={userId:'user',productId:CLUB_PRODUCT,tariffId:IDEOLOGY_TARIFF,sourceId:'source',end,kind:'subscription' as const};
  assertEquals(currentClubSource({id:'source',user_id:'user',product_id:CLUB_PRODUCT,tariff_id:IDEOLOGY_TARIFF,status:'active',is_trial:false,
    access_start_at:'2020-01-01T00:00:00Z',access_end_at:'2099-01-01T00:00:00+00:00'},p),true);
});

Deno.test('explicitly rejected historical evidence cannot authorize a transition', async () => {
  const db=fixture({purchaseSnapshot:{reject_reason:'owner_rejected_source'}});
  const a=await db.run();assertEquals(a.some(x=>x.outcome==='transitioned'),false);assertEquals(db.writes,[]);
});
