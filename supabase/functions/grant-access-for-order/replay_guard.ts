// Sequential replay protection only: separate REST writes are not transactional.
export type ReplayAccessRow = {
  id: string; product_id: string; order_id: string | null; status: string;
  expires_at?: string | null; access_end_at?: string | null; tariff_id?: string | null;
  meta?: Record<string, unknown> | null;
};

export async function loadGrantReplayState(db: any, order: { id: string; user_id: string; product_id: string; product?: { code?: string } | null }) {
  const checked = async (query: any, stage: string) => {
    const result = await query;
    if (result.error) throw new Error(`access_replay_${stage}_lookup_failed`);
    return result.data;
  };
  const fields = 'id,product_id,order_id,status,meta';
  const entitlement = await checked(db.from('entitlements').select(`${fields},expires_at`)
    .eq('order_id', order.id).eq('user_id', order.user_id).maybeSingle(), 'entitlement') as ReplayAccessRow | null;
  const subscription = await checked(db.from('subscriptions_v2').select(`${fields},access_end_at,tariff_id`)
    .eq('order_id', order.id).eq('user_id', order.user_id).maybeSingle(), 'subscription') as ReplayAccessRow | null;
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
    if (isCurrentPrimary && ['revoked', 'cancelled', 'suspended'].includes(row.status)) {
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
