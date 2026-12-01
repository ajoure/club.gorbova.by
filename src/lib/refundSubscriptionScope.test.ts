import { describe, it, expect, vi } from 'vitest';
import { readRefundSubscriptionScope } from '../../supabase/functions/_shared/refund-subscription-scope';
const id = (n: number) => String(n).padStart(6, '0');
const rows = (n: number, extra: (i: number) => object = () => ({})) =>
  Array.from({ length: n }, (_, i) => ({ id: id(i), user_id: 'user', product_id: 'product', ...extra(i) }));
function client(tables: Record<string, any[]>, fail?: (table: string, after: string) => boolean) {
  const reads: { table: string; after: string }[] = [];
  return { reads, from(table: string) {
    let data = tables[table] ?? [], after = '', limit = 0;
    const q: any = {
      select: () => q,
      eq: (key: string, value: string) => { data = data.filter(row => row[key] === value); return q; },
      in: (key: string, values: string[]) => { expect(values.length).toBeLessThanOrEqual(100); data = data.filter(row => values.includes(row[key])); return q; },
      order: (key: string, options: object) => { expect(key).toBe('id'); expect(options).toEqual({ ascending: true }); return q; },
      limit: (size: number) => { limit = size; return q; },
      gt: (key: string, value: string) => { expect(key).toBe('id'); after = value; return q; },
      then: (resolve: any) => { reads.push({ table, after }); return Promise.resolve({
        data: data.filter(row => row.id > after).sort((a,b) => a.id.localeCompare(b.id)).slice(0, limit),
        error: fail?.(table, after) ? { message: 'unavailable' } : null,
      }).then(resolve); },
    };
    return q;
  } };
}
describe('complete refund subscription scope', () => {
  it('accepts more than ten local rows and deduplicates provider IDs', async () => {
    const c = client({ orders_v2: rows(1), subscriptions_v2: rows(25, () => ({ meta: { bepaid_subscription_id: 'sbs_same' } })),
      provider_subscriptions: [{ id: 'provider', order_id: id(0), provider: 'bepaid', provider_subscription_id: 'sbs_same' }] });
    expect(await readRefundSubscriptionScope(c, 'user', 'product')).toEqual(['sbs_same']);
  });
  it('checks all pages of local rows, orders and provider links without crossing user/product/provider', async () => {
    const c = client({ orders_v2: rows(205),
      subscriptions_v2: [...rows(205, i => ({ meta: { bepaid_subscription_id: `sbs_local${i}` } })),
        { id:'zz', user_id:'other', product_id:'product', meta:{ bepaid_subscription_id:'invalid' } },
        { id:'zzz', user_id:'user', product_id:'other', meta:{ bepaid_subscription_id:'invalid' } }],
      provider_subscriptions: [...rows(205, i => ({ order_id:id(204), provider:'bepaid', provider_subscription_id:`sbs_provider${i}` })),
        {id:'z',order_id:id(204),provider:'stripe',provider_subscription_id:'invalid'},
        {id:'zz',order_id:'foreign',provider:'bepaid',provider_subscription_id:'invalid'}] });
    const result = await readRefundSubscriptionScope(c, 'user', 'product');
    expect(result).toHaveLength(410);
    expect(result).toContain('sbs_local204'); expect(result).toContain('sbs_provider204');
    expect(c.reads.filter(r => r.table === 'orders_v2')).toHaveLength(3);
    expect(c.reads.filter(r => r.table === 'subscriptions_v2')).toHaveLength(3);
  });
  it.each(['orders_v2','subscriptions_v2','provider_subscriptions'])('fails closed on a later %s page', async table => {
    const c = client({ orders_v2: rows(101), subscriptions_v2: rows(101),
      provider_subscriptions: rows(101, () => ({ order_id:id(0),provider:'bepaid',provider_subscription_id:'sbs_ok' })) },
      (name, after) => name === table && !!after);
    await expect(readRefundSubscriptionScope(c,'user','product')).rejects.toThrow('subscription_scope_requires_review');
  });
  it.each(['bad-id',123,{},true])('rejects malformed linked ID %j even after the first page', async value => {
    const c = client({orders_v2:rows(1),subscriptions_v2:rows(101,i=>({meta:{bepaid_subscription_id:i===100?value:null}}))});
    await expect(readRefundSubscriptionScope(c,'user','product')).rejects.toThrow();
  });
  it('reads an extra page for exact page multiples and preserves empty-scope fail closure', async () => {
    const c = client({orders_v2:rows(1),subscriptions_v2:rows(100)});
    expect(await readRefundSubscriptionScope(c,'user','product')).toEqual([]);
    expect(c.reads.filter(r=>r.table==='subscriptions_v2')).toHaveLength(2);
    await expect(readRefundSubscriptionScope(client({}),'user','product')).rejects.toThrow();
  });
  it('rejects a repeated/non-progressing page rather than returning partial results', async () => {
    const q: any = {select:()=>q,eq:()=>q,order:()=>q,limit:()=>q,gt:()=>q,
      then:(resolve:any)=>Promise.resolve({data:rows(100),error:null}).then(resolve)};
    await expect(readRefundSubscriptionScope({from:()=>q},'user','product')).rejects.toThrow();
  });
});
