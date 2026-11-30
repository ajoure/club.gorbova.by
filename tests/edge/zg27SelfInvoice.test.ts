import { describe, expect, it, vi } from 'vitest';
import { load } from './zg27-ingress-harness';
import * as guard from '../../supabase/functions/_shared/zg27-checkout-guard';
import * as policy from '../../supabase/functions/_shared/zg27-policy';
import * as pending from '../../supabase/functions/_shared/pending-purchase';

function fixture(category: 'first' | 'repeat') {
  const tier = policy.ZG27_TIERS[category];
  const offer: any = { id: 'invoice-offer', tariff_id: tier.tariffId, amount: tier.totalMinor / 100,
    is_active: true, offer_type: 'invoice', payment_method: 'bank_transfer', installment_count: 1,
    tariffs: { id: tier.tariffId, product_id: policy.ZG27_PRODUCT_ID, is_active: true,
      products_v2: { id: policy.ZG27_PRODUCT_ID, is_active: true, status: 'active' } } };
  const state: any = { category, eligible: true, total: tier.totalMinor / 100, addon: false, order: null, owner: 'profile' };
  const writes: string[] = [];
  const item = () => ({ role: 'primary', product_id: policy.ZG27_PRODUCT_ID, tariff_id: tier.tariffId, product_name: 'ZG27', tariff_name: category });
  const db = { auth: { getUser: async () => ({ data: { user: { id: 'buyer' } }, error: null }) },
    rpc: async (name: string, args: any) => {
      if (name === 'zg27_purchase_eligibility_v1') {
        expect(args.p_user_id).toBe('buyer');
        return { data: { eligible: state.eligible, category: state.category, policy_version: 'zg27-v1' }, error: null };
      }
      writes.push(name);
      if (name === 'generate_order_number') return { data: 'SYNTHETIC-1', error: null };
      if (name === 'crm_claim_pending_purchase') {
        state.order = { ...args.p_order, id: 'owned-order' };
        return { data: { order: state.order, attempt_id: 'attempt', state: 'claimed' }, error: null };
      }
      return { data: true, error: null };
    }, from(table: string) {
      const data = () => table === 'profiles' ? { id: 'profile' }
        : table === 'client_legal_details' ? { id: 'legal', profile_id: state.owner, client_type: 'legal_entity' }
        : table === 'tariff_offers' ? offer : table === 'tariffs' ? { id: tier.tariffId, product_id: policy.ZG27_PRODUCT_ID }
        : table === 'products_v2' ? { id: policy.ZG27_PRODUCT_ID, currency: 'BYN' } : null;
      const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: data(), error: null }),
        insert: async () => { writes.push(table); return { error: null }; } };
      return q;
    } };
  const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('canonical-document-send')
    ? { success: true } : { document_id: 'doc' }), { status: 200 }));
  const h = load('supabase/functions/invoice-checkout-issue/index.ts', {
    'npm:@supabase/supabase-js@2': { createClient: () => db },
    '../_shared/pending-purchase.ts': pending, '../_shared/zg27-checkout-guard.ts': guard,
    '../_shared/sales-runtime/checkout-auth.ts': { cbAlumniOfferAllowed: async () => true },
    '../_shared/crm-routing.ts': { resolveOfferRouting: async () => ({ ok: false }) },
    '../_shared/resolve-composable-checkout.ts': { ComposableCheckoutError: class extends Error {}, resolveComposableCheckout: async () => ({
      total: state.total, subtotal: state.total, adjustment_amount: 0, currency: 'BYN', items: state.addon ? [item(), { ...item(), role: 'addon' }] : [item()] }) },
    '../_shared/purchase-composition-title.ts': { buildPurchaseCompositionTitle: () => 'ZG27' },
  }, { fetch });
  const run = () => h.handler(new Request('https://synthetic.invalid', { method: 'POST', headers: { Authorization: 'Bearer synthetic' },
    body: JSON.stringify({ product_id: policy.ZG27_PRODUCT_ID, offer_id: offer.id, legal_details_id: 'legal' }) }));
  return { state, offer, writes, fetch, run };
}

describe('ZG27 self-service legal entity invoice', () => {
  for (const category of ['first', 'repeat'] as const) it(`issues the buyer's ${category} full price with the frozen access cap`, async () => {
    const f = fixture(category);
    expect((await f.run()).status).toBe(200);
    expect(f.state.order).toMatchObject({ user_id: 'buyer', final_price: policy.ZG27_TIERS[category].totalMinor / 100, payer_type: 'legal_entity', status: 'pending' });
    expect(f.state.order.meta.source).toBe('invoice_checkout');
    expect(f.state.order.meta.zg27_invoice_access.service_period_to).toBe('2027-04-30');
    expect(f.state.order.meta.document_data).toMatchObject({ service_period_from: null, service_period_to: '2027-04-30', months_count: null });
    expect(f.state.order.purchase_snapshot.course_access.end_exclusive).toBe(policy.ZG27_ACCESS_END_EXCLUSIVE);
  });
  it.each(['wrong-category', 'outsider', 'stale-price', 'installments', 'pay-now', 'addons', 'foreign-requisites'])('denies %s before any order, document or send', async kind => {
    const f = fixture('repeat');
    if (kind === 'wrong-category') f.state.category = 'first';
    if (kind === 'outsider') { f.state.category = 'not_eligible'; f.state.eligible = false; }
    if (kind === 'stale-price') f.offer.amount = 900;
    if (kind === 'installments') f.offer.installment_count = 2;
    if (kind === 'pay-now') { f.offer.offer_type = 'pay_now'; f.offer.payment_method = 'full_payment'; }
    if (kind === 'addons') f.state.addon = true;
    if (kind === 'foreign-requisites') f.state.owner = 'someone-else';
    expect((await f.run()).status).toBeGreaterThanOrEqual(400);
    expect(f.writes).toEqual([]); expect(f.fetch).not.toHaveBeenCalled();
  });
});
