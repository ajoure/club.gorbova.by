import { describe, expect, it, vi } from 'vitest';
import { load } from './zg27-ingress-harness';

function fixture(opts: { owned?: boolean; state?: string; bankPaid?: number; queue?: boolean; payment?: boolean; ambiguous?: boolean } = {}) {
  const writes: [string, any][] = [];
  const row = { provider_subscription_id: 'sbs_synthetic', user_id: 'recipient', subscription_v2_id: 'purchase',
    state: opts.state || 'redirecting', meta: { tracking_id: 'synthetic-tracking', repayment: { payment_link_id: 'synthetic-link' } } };
  const db: any = { auth: { getUser: async () => ({ data: { user: { id: 'recipient' } } }) },
    rpc: async () => ({ data: opts.owned !== false }), from(table: string) {
      let mutation = false;
      const filters: [string, any][] = [];
      const result = () => ({ data: table === 'payments_v2' ? (opts.payment ? [{ id: 'synthetic-payment' }] : [])
        : table === 'payment_reconcile_queue' ? (opts.queue ? [{ id: 'synthetic-receipt' }] : [])
        : table === 'provider_subscriptions' ? (filters.some(([k]) => k === 'user_id') && opts.owned === false ? [] : [row])
        : table === 'subscriptions_v2' ? { meta: {}, access_end_at: '2027-01-01' } : [], error: null });
      const q: any = { select: () => q, eq: (k: string, v: any) => { filters.push([k, v]); return q; }, in: () => q, limit: () => q,
        update: (value: any) => { mutation = true; writes.push([table, value]); return q; },
        insert: (value: any) => { writes.push([table, value]); return q; },
        maybeSingle: async () => ({ data: row, error: null }), single: async () => result(),
        then: (resolve: any) => Promise.resolve(mutation ? { data: [], error: null } : result()).then(resolve) };
      return q;
    } };
  let canceled = false;
  const fetch = vi.fn(async (_url: string, request: any) => {
    if (request?.method === 'POST') { canceled = true; if (opts.ambiguous) throw Error('timeout'); return new Response(null, { status: 200 }); }
    return Response.json({ subscription: { id: row.provider_subscription_id,
      state: canceled ? 'canceled' : row.state, paid_billing_cycles: opts.bankPaid ?? 0 } });
  });
  const credentials = { getBepaidCredsStrict: async () => ({}), isBepaidCredsError: () => false, createBepaidAuthHeader: () => 'synthetic' };
  const proof = load('supabase/functions/_shared/unpaid-provider-cancellation.ts', {}, { fetch, AbortSignal }).exports;
  const h = load('supabase/functions/bepaid-cancel-subscriptions/index.ts', {
    'npm:@supabase/supabase-js@2': { createClient: () => db },
    '../_shared/bepaid-credentials.ts': credentials,
    '../_shared/unpaid-provider-cancellation.ts': proof,
    '../_shared/subscription-self-service.ts': load('supabase/functions/_shared/subscription-self-service.ts', {}).exports,
  }, { fetch });
  const call = (byPurchase = false) => h.handler(new Request('https://synthetic.invalid', { method: 'POST', headers: { Authorization: 'Bearer synthetic' },
    body: JSON.stringify(byPurchase ? { subscription_v2_id: 'purchase' } : { subscription_ids: ['sbs_synthetic'] }) }));
  return { writes, fetch, call, row };
}

describe('unpaid redirecting mandate cancellation', () => {
  it.each([false, true])('administrator cancels the owned mandate, keeps purchase/access untouched (lookup by purchase=%s)', async (byPurchase) => {
    const f = fixture();
    const response = await f.call(byPurchase);
    expect(await response.json()).toMatchObject({ canceled: ['sbs_synthetic'], failed: [] });
    expect(f.fetch.mock.calls.map(([, options]) => options?.method || 'GET')).toEqual(['GET', 'POST', 'GET']);
    expect(f.writes.some(([table]) => table === 'subscriptions_v2' || table === 'orders_v2')).toBe(false);
    expect(f.writes).toContainEqual(['provider_subscriptions', { state: 'canceled' }]);
  });
  it('refuses another customer before any bank request', async () => {
    const f = fixture({ owned: false });
    expect((await f.call()).status).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
  });
  it.each([{ bankPaid: 1 }, { queue: true }, { payment: true }])('stale redirecting with money evidence cannot cancel (%j)', async (opts) => {
    const f = fixture(opts);
    const result = await (await f.call()).json();
    expect(result.canceled).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(f.fetch.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
    expect(f.writes.some(([table]) => table === 'subscriptions_v2' || table === 'provider_subscriptions')).toBe(false);
  });
  it('ambiguous cancel leaves the local attempt blocking, never claims success or retries', async () => {
    const f = fixture({ ambiguous: true });
    const result = await (await f.call()).json();
    expect(result.canceled).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.writes.some(([table]) => table === 'subscriptions_v2' || table === 'provider_subscriptions')).toBe(false);
  });
});
