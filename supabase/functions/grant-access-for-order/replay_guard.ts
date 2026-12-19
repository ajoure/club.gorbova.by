import { parseTrackingId } from './provider_linked_subscription_resolver.ts';

// Sequential replay protection only: separate REST writes are not transactional.
export type ReplayAccessRow = {
  id: string; product_id: string; order_id: string | null; status: string;
  expires_at?: string | null; access_end_at?: string | null; tariff_id?: string | null;
  meta?: Record<string, unknown> | null;
};

export async function loadGrantReplayState(db: any, order: { id: string; user_id: string; product_id: string; tariff_id?: string | null; bepaid_subscription_id?: string | null; product?: { code?: string } | null }) {
  const checked = async (query: any, stage: string) => {
    const result = await query;
    if (result.error) throw new Error(`access_replay_${stage}_lookup_failed`);
    return result.data;
  };
  const fields = 'id,product_id,order_id,status,meta';
  const entitlement = await checked(db.from('entitlements').select(`${fields},expires_at`)
    .eq('order_id', order.id).eq('user_id', order.user_id).maybeSingle(), 'entitlement') as ReplayAccessRow | null;
  const orderSubscriptions = (await checked(db.from('subscriptions_v2').select(`${fields},access_end_at,tariff_id`)
    .eq('order_id', order.id).eq('user_id', order.user_id), 'subscription') || []) as ReplayAccessRow[];
  let subscription: ReplayAccessRow | null = orderSubscriptions[0] || null;
  if (orderSubscriptions.length > 1) {
    // Never choose by recency/status alone. Only canonical bePaid linkage can
    // disambiguate a current chain from canceled historical chains.
    let query = db.from('provider_subscriptions')
      .select('subscription_v2_id,state,order_id,meta').eq('provider', 'bepaid');
    query = order.bepaid_subscription_id
      ? query.eq('provider_subscription_id', order.bepaid_subscription_id)
      : query.eq('order_id', order.id);
    const links = (await checked(query, 'provider_subscription') || []) as { subscription_v2_id: string; state: string; order_id: string | null; meta?: { tracking_id?: string } }[];
    const liveLinks = links.filter(p => ['active', 'pending'].includes(p.state)
      && !orderSubscriptions.some(s => s.id === p.subscription_v2_id && s.status === 'canceled'));
    for (const link of liveLinks) {
      const tracking = link.meta?.tracking_id;
      const parsed = tracking ? parseTrackingId(tracking) : null;
      if (link.order_id !== order.id || (tracking && (!parsed
        || parsed.subscription_v2_id !== link.subscription_v2_id.toLowerCase()
        || parsed.order_id !== order.id.toLowerCase()))) {
        throw new Error('access_replay_subscription_ambiguous');
      }
    }
    const linkedIds = new Set(liveLinks.map(p => p.subscription_v2_id));
    const selected = orderSubscriptions.filter(s => linkedIds.has(s.id));
    if (linkedIds.size !== 1 || selected.length !== 1
      || selected[0].product_id !== order.product_id
      || (order.tariff_id && selected[0].tariff_id !== order.tariff_id)
      || orderSubscriptions.some(s => s.id !== selected[0].id && s.status !== 'canceled')) {
      throw new Error('access_replay_subscription_ambiguous');
    }
    subscription = selected[0];
  }
  // Manual edits preserve physical order_id; their marker may refer to a later order.
  let productEntitlement = await checked(db.from('entitlements').select(`${fields},expires_at`)
    .eq('user_id', order.user_id).eq('product_id', order.product_id).maybeSingle(), 'product_entitlement') as ReplayAccessRow | null;
  if (!productEntitlement && order.product?.code) {
    productEntitlement = await checked(db.from('entitlements').select(`${fields},expires_at`)
      .eq('user_id', order.user_id).eq('product_code', order.product.code).is('product_id', null)
      .maybeSingle(), 'legacy_entitlement') as ReplayAccessRow | null;
  }
  const productSubscriptions = (await checked(db.from('subscriptions_v2').select(`${fields},access_end_at,tariff_id`)
    .eq('user_id', order.user_id).eq('product_id', order.product_id), 'product_subscriptions') || []) as ReplayAccessRow[];
  const extended = productSubscriptions.find(s => Array.isArray(s.meta?.extended_by_orders)
    && (s.meta!.extended_by_orders as unknown[]).includes(order.id)) || null;
  const resolvedSubscription = subscription?.product_id === order.product_id ? subscription : extended;
  const rows = [productEntitlement, ...productSubscriptions].filter(Boolean) as ReplayAccessRow[];
  for (const row of rows) {
    const isCurrentPrimary = (row.id === entitlement?.id && entitlement.product_id === order.product_id)
      || row.id === resolvedSubscription?.id;
    if (isCurrentPrimary && ['revoked', 'canceled', 'suspended'].includes(row.status)) {
      return { entitlement, subscription, extended, preserved: row };
    }
    const meta = row.meta || {};
    if (!Object.prototype.hasOwnProperty.call(meta, 'manual_access_edit_last_at')
      && !Object.prototype.hasOwnProperty.call(meta, 'manual_access_edit_last_order_id')) continue;
    const marker = typeof meta.manual_access_edit_last_order_id === 'string'
      ? meta.manual_access_edit_last_order_id.trim().toLowerCase() : null;
    if (row.order_id === order.id || marker === order.id.toLowerCase() || typeof marker !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(marker.trim())) {
      return { entitlement, subscription, extended, preserved: row };
    }
    // Only persisted same-user/product lineage proves this edit belongs to another purchase.
    const otherOrder = await checked(db.from('orders_v2').select('id').eq('id', marker.trim())
      .eq('user_id', order.user_id).eq('product_id', order.product_id).maybeSingle(), 'manual_order');
    if (!otherOrder || String(otherOrder.id).trim().toLowerCase() === order.id.toLowerCase()) return { entitlement, subscription, extended, preserved: row };
  }
  return { entitlement, subscription, extended, preserved: null };
}
