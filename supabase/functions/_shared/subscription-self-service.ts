/* eslint-disable @typescript-eslint/no-explicit-any -- DB adapter supports legacy JSON and archived order shapes; all failures deny self-service. */
// Server-only classification by the specific subscription/order, never by user history.
// deno-lint-ignore-file no-explicit-any
export type SubscriptionKind = 'installment' | 'monthly' | 'unknown';
export const installmentNotice = 'Рассрочка: списания по графику. По вопросам напишите в поддержку';
export const unknownNotice = 'Тип подписки не определён. По вопросам напишите в поддержку';
const live = ['active', 'trial', 'past_due', 'redirecting', 'pending'];
const uuid = (v: any) => typeof v === 'string' && /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
const obj = (v: any): any => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
export function installmentMeta(value: any): boolean {
  const m = obj(value);
  return ['installment','repayment','zg27_installment','zg27_installment_orders','installment_progress','installment_status','repayment_last_payment_link_id']
    .some(k => m[k] != null && m[k] !== false)
    || m.is_installment === true || Number(m.installment_count) > 1 || Number(m.billing_cycles) > 0;
}
const finite = (p: any) => p?.infinite === false || Number(p?.billing_cycles) > 0;
const offerInstallment = (o: any) => o?.is_installment === true || o?.payment_method === 'internal_installment' || Number(o?.installment_count) > 1 || installmentMeta(o?.meta);
const recurring = (o: any) => obj(o?.meta).recurring?.is_recurring === true;
async function rows(q: any): Promise<any[]> { const r = await q; if (r.error) throw new Error('policy_read_failed'); return r.data || []; }
async function one(q: any): Promise<any> { const a = await rows(q); if (a.length > 1) throw new Error('policy_identity_ambiguous'); return a[0]; }
export async function subscriptionKind(db: any, input: {subscriptionId?: string; providerId?: string; userId: string}): Promise<SubscriptionKind> {
  try {
    let providers: any[] = [];
    let sub: any;
    if (input.providerId) {
      providers = await rows(db.from('provider_subscriptions').select('*').eq('provider_subscription_id', input.providerId));
      if (providers.length !== 1 || providers[0].user_id !== input.userId) return 'unknown';
      if (providers[0].subscription_v2_id) sub = await one(db.from('subscriptions_v2').select('*').eq('id', providers[0].subscription_v2_id));
    } else if (input.subscriptionId) {
      sub = await one(db.from('subscriptions_v2').select('*').eq('id', input.subscriptionId));
      providers = await rows(db.from('provider_subscriptions').select('*').eq('subscription_v2_id', input.subscriptionId));
    }
    if (sub && sub.user_id !== input.userId) return 'unknown';
    if (!sub && !providers.length) return 'unknown';
    if (providers.some(p => p.user_id !== input.userId)) return 'unknown';
    const orderIds = [...new Set([sub?.order_id, ...providers.flatMap(p => [p.order_id, obj(p.meta).order_id])].filter(uuid))];
    const orders: any[] = [];
    for (const id of orderIds) {
      const o = await one(db.from('orders_v2').select('*').eq('id', id));
      if (o) { if (o.user_id !== input.userId) return 'unknown'; orders.push(o); continue; }
      const b = await one(db.from('_orders_orphan_cleanup_2026_05_backup').select('id,user_id,product_id,meta,snapshot').eq('id',id));
      if (!b) continue;
      const s = obj(b.snapshot);
      if (b.id !== s.id || b.user_id !== input.userId || s.user_id !== input.userId || b.product_id !== s.product_id) return 'unknown';
      orders.push({...s, meta:{...obj(b.meta),...obj(s.meta)}});
    }
    if (installmentMeta(sub?.meta) || providers.some(p => installmentMeta(p.meta) || finite(p.raw_data?.plan) || finite(p.meta?.provider_snapshot?.plan)) || orders.some(o => installmentMeta(o.meta))) return 'installment';
    // Exact row/contract associations only. Closed schedules still identify the purchase type.
    const checks: any[] = [];
    if (sub?.id) {
      checks.push(db.from('installment_payments').select('id').eq('subscription_id',sub.id).limit(1));
      checks.push(db.from('installment_replacement_links').select('link_id').eq('subscription_v2_id',sub.id).limit(1));
    }
    for (const id of orderIds) for (const table of ['installment_payments','installment_replacement_links','historical_manual_installments']) checks.push(db.from(table).select('order_id').eq('order_id',id).limit(1));
    for (const p of providers) for (const id of [p.id,p.provider_subscription_id]) checks.push(db.from('installment_replacement_links').select('link_id').eq('provider_subscription_id',id).limit(1));
    // provider_subscription_id on replacement links is text; no guessed UUID casts.
    for (const q of checks) if ((await rows(q)).length) return 'installment';
    let monthly = false;
    for (const o of orders) {
      if (o.payment_plan_id) { const plan = await one(db.from('payment_plans').select('plan_type').eq('id',o.payment_plan_id)); if (['installment','bank_installment'].includes(plan?.plan_type)) return 'installment'; }
    }
    const offerIds = [...new Set([...orders.map(o=>o.offer_id),obj(sub?.meta).offer_id].filter(uuid))];
    for (const id of offerIds) {
      const o = await one(db.from('tariff_offers').select('*').eq('id',id));
      if (offerInstallment(o)) return 'installment';
      if (recurring(o)) monthly = true;
    }
    const tariffPairs = [sub,...orders].filter(x=>x?.tariff_id && x?.product_id);
    for (const pair of tariffPairs) {
      const t = await one(db.from('tariffs').select('id,product_id').eq('id',pair.tariff_id));
      if (!t || t.product_id !== pair.product_id) return 'unknown';
      const offers = await rows(db.from('tariff_offers').select('*').eq('tariff_id',t.id));
      if (offers.some(recurring) && !offers.some(offerInstallment)) monthly = true;
    }
    if (providers.some(p => live.includes(p.state) && (p.raw_data?.plan?.infinite === true || p.meta?.provider_snapshot?.plan?.infinite === true))) monthly = true;
    return monthly ? 'monthly' : 'unknown';
  } catch { return 'unknown'; }
}
export function selfServiceDenied(kind: SubscriptionKind): Response | null {
  return kind === 'monthly' ? null : new Response(JSON.stringify({error:kind === 'installment' ? installmentNotice : unknownNotice,code:`self_service_${kind}_blocked`}),{status:403,headers:{'Content-Type':'application/json','Access-Control-Allow-Origin':'*'}});
}
export { live as liveSubscriptionStates };
