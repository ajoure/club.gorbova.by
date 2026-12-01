/** Read the complete same-user/product scope. Never accept a truncated page. */
const PAGE_SIZE = 100;
const MAX_PAGES = 100; // Resource guard only: exceeding it still fails closed.
type Row = { id: string; [key: string]: any };

async function allPages(query: () => any): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let request = query().order('id', { ascending: true }).limit(PAGE_SIZE);
    if (after) request = request.gt('id', after);
    const { data, error } = await request;
    if (error || !Array.isArray(data) || data.length > PAGE_SIZE) throw new Error('subscription_scope_requires_review');
    for (const row of data) {
      if (typeof row.id !== 'string' || (after !== null && row.id <= after)) throw new Error('subscription_scope_requires_review');
      after = row.id;
      rows.push(row);
    }
    if (data.length < PAGE_SIZE) return rows;
  }
  throw new Error('subscription_scope_requires_review');
}

export async function readRefundSubscriptionScope(client: any, userId: string, productId: string): Promise<string[]> {
  const orders = await allPages(() => client.from('orders_v2').select('id')
    .eq('user_id', userId).eq('product_id', productId));
  if (!orders.length) throw new Error('subscription_scope_requires_review');
  const local = await allPages(() => client.from('subscriptions_v2').select('id,meta')
    .eq('user_id', userId).eq('product_id', productId));
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (value === null || value === undefined || value === '') return;
    if (typeof value !== 'string' || !/^sbs_[a-z0-9]+$/i.test(value)) throw new Error('subscription_scope_requires_review');
    ids.add(value);
  };
  for (const row of local) add(row.meta?.bepaid_subscription_id);
  // Keep the existing provider/order linkage, including historical same-product orders.
  for (let start = 0; start < orders.length; start += PAGE_SIZE) {
    const batch = orders.slice(start, start + PAGE_SIZE).map(row => row.id);
    const provider = await allPages(() => client.from('provider_subscriptions').select('id,provider_subscription_id')
      .eq('provider', 'bepaid').in('order_id', batch));
    for (const row of provider) add(row.provider_subscription_id);
  }
  return [...ids];
}
