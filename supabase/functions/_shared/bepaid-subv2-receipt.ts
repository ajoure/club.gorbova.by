import { finalizeComposablePurchase } from './finalize-composable-purchase.ts';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const exactTracking = new RegExp(`^subv2:(${uuid}):order:(${uuid})$`, 'i');
async function read(query: any) {
  const { data, error } = await query;
  if (error) throw new Error('subv2_receipt_lookup_failed');
  return data;
}
/** An explicit initial checkout identity must never fall through to a new order. */
export async function settleSubv2StatementReceipt(db: any, row: any, dryRun: boolean) {
  const tracking = String(row.tracking_id || '');
  if (!tracking.toLowerCase().startsWith('subv2:')) return null;
  const match = exactTracking.exec(tracking);
  if (!match) throw new Error('subv2_receipt_invalid_tracking');
  const [, subscriptionId, orderId] = match;
  const uid = row.uid || row.bepaid_uid;
  const status = String(row.status_normalized || row.status || '').toLowerCase();
  const type = String(row.transaction_type || 'payment').toLowerCase();
  if (!uid || !['succeeded','successful','успешный'].includes(status) ||
      !['payment','capture','sale','платеж','платёж'].includes(type)) throw new Error('subv2_receipt_not_successful_payment');
  const order = await read(db.from('orders_v2').select('*').eq('id', orderId).maybeSingle());
  const sub = await read(db.from('subscriptions_v2').select('*').eq('id', subscriptionId).maybeSingle());
  if (!order || !sub || sub.order_id !== order.id ||
      ['user_id','profile_id','product_id','tariff_id'].some(k => !order[k] || sub[k] !== order[k])) {
    throw new Error('subv2_receipt_identity_or_money_mismatch');
  }
  // A real later bank cycle is owned by the existing canonical rebill path.
  // Manual receipts (even subsequently assigned a bank UID) are never proof.
  if (order?.status === 'paid') {
    const bankHistory = await read(db.from('payments_v2').select('*').eq('order_id',order.id).eq('status','succeeded').gt('amount',0));
    if (bankHistory.some((p: any) => p.provider === 'bepaid' && p.provider_payment_id &&
        p.provider_payment_id !== uid && p.origin !== 'manual_admin')) return null;
  }
  if (!order || !sub || sub.order_id !== order.id || !order.user_id || !order.profile_id ||
      ['user_id','profile_id','product_id','tariff_id'].some(k => !order[k] || sub[k] !== order[k]) ||
      !['pending','past_due','active','trial'].includes(sub.status) || order.is_deleted ||
      order.meta?.do_not_grant_access || order.meta?.refund_candidate || order.payment_plan_id ||
      order.meta?.installment || order.meta?.zg27_installment ||
      Number(row.amount) !== Number(order.final_price) || row.currency !== order.currency ||
      !Number.isFinite(Number(row.amount)) || Number(row.amount) <= 0 || !row.paid_at ||
      !Number.isFinite(Date.parse(row.paid_at))) throw new Error('subv2_receipt_identity_or_money_mismatch');
  const providers = await read(db.from('provider_subscriptions').select('*').eq('provider','bepaid')
    .eq('subscription_v2_id', sub.id));
  if (providers.length !== 1 || providers[0].order_id !== order.id || providers[0].user_id !== order.user_id ||
      !['pending','active'].includes(providers[0].state) || providers[0].meta?.tracking_id !== tracking) throw new Error('subv2_receipt_provider_link_mismatch');
  const prior = await read(db.from('payments_v2').select('*').eq('provider','bepaid').eq('provider_payment_id',uid).maybeSingle());
  const duplicate = prior?.order_id === order.id && prior.status === 'succeeded' &&
    Number(prior.amount) === Number(row.amount) && prior.currency === row.currency &&
    prior.user_id === order.user_id && prior.profile_id === order.profile_id;
  if (prior && !duplicate && (prior.order_id || prior.status !== 'succeeded' || Number(prior.amount) !== Number(row.amount) ||
      prior.currency !== row.currency || (prior.user_id && prior.user_id !== order.user_id) ||
      (prior.profile_id && prior.profile_id !== order.profile_id))) throw new Error('subv2_receipt_uid_conflict');
  if (duplicate && order.status !== 'paid') throw new Error('subv2_receipt_duplicate_order_not_paid');
  if (!duplicate) {
    const paid = await read(db.from('payments_v2').select('id').eq('order_id',order.id).eq('status','succeeded').gt('amount',0));
    if (!['pending','processing'].includes(order.status) || Number(order.paid_amount || 0) !== 0 || paid.length) {
      throw new Error('subv2_receipt_order_already_paid');
    }
  }
  if (dryRun) return { order_id: order.id, subscription_id: sub.id, expected_orders_created: 0,
    expected_payments_created: prior ? 0 : 1, duplicate, will_invoke_grant: true };
  const receipt = await read(db.rpc('settle_bepaid_initial_tracking_receipt_v1', {
    p_order_id: order.id, p_subscription_id: sub.id,
    p_payment: { provider:'bepaid',provider_payment_id:uid,status:'succeeded',amount:Number(row.amount),
      currency:row.currency,paid_at:row.paid_at,transaction_type:'payment',origin:'statement_sync',
      meta:{source:'subv2_statement_receipt',tracking_id:tracking} },
  }));
  if (receipt.order_id !== order.id || !receipt.payment_id) throw new Error('subv2_receipt_settlement_mismatch');
  await finalizeComposablePurchase(db,{primaryOrderId:order.id,paymentId:receipt.payment_id,source:'subv2_statement_receipt'});
  return { order_id:order.id,subscription_id:sub.id,expected_orders_created:0,duplicate };
}
