import type {JsonRecord,PaidPrimaryExpected} from './paid_primary_plan.ts';

export interface SnapshotSource {
  orderId:string; productId:string; productCode:string; userId:string;
  receiptId:string; subscriptionId:string|null;
  resolvedSubscriptionEnd:string|null;
}
export async function resolvePaidReceiptForOrder(db:any, orderId:string, suppliedId?:unknown, allowPartiallyRefundedAddon=false):Promise<JsonRecord|null> {
  if(suppliedId!=null && (typeof suppliedId!=='string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(suppliedId)))
    throw new Error('paid_primary_receipt_id_invalid');
  let query=db.from('payments_v2').select('*');
  query=allowPartiallyRefundedAddon?query.in('status',['succeeded','partially_refunded']):query.eq('status','succeeded');
  query=suppliedId?query.eq('id',suppliedId):query.eq('order_id',orderId).order('paid_at',{ascending:true}).limit(1);
  const {data:receipt,error}=await query.maybeSingle();
  if(error)throw new Error('paid_primary_receipt_lookup_failed');
  if(!receipt)return null;
  if(allowPartiallyRefundedAddon && (receipt.is_deleted || Number(receipt.amount)<=Number(receipt.refunded_amount||0)))
    throw new Error('paid_primary_addon_receipt_not_eligible');
  if(receipt.order_id!==orderId){
    // A group child uses the parent's receipt only through persisted allocation.
    const {data:items,error:itemError}=await db.from('order_group_items').select('order_group_id')
      .eq('order_id',orderId);
    if(itemError)throw new Error('paid_primary_group_lookup_failed');
    let matched=false;
    for(const item of items||[]){
      const {data:group,error:groupError}=await db.from('order_groups').select('primary_order_id,status')
        .eq('id',item.order_group_id).maybeSingle();
      if(groupError)throw new Error('paid_primary_group_lookup_failed');
      if(group?.primary_order_id===receipt.order_id && (group.status==='paid'||(allowPartiallyRefundedAddon&&group.status==='partial_refund')))matched=true;
    }
    if(!matched)throw new Error('paid_primary_receipt_lineage_mismatch');
  }
  return receipt;
}
/** SELECT-only. Full PostgREST rows retain timestamp strings for JSONB CAS. */
export async function loadPaidPrimaryExpected(db:any, source:SnapshotSource):Promise<PaidPrimaryExpected> {
  async function one(query:any):Promise<JsonRecord|null> {
    const {data,error}=await query.maybeSingle();
    if(error)throw new Error('paid_primary_snapshot_unavailable');
    return data;
  }
  const order=await one(db.from('orders_v2').select('*').eq('id',source.orderId));
  const receipt=await one(db.from('payments_v2').select('*').eq('id',source.receiptId));
  if(!order||order.is_deleted===true||!receipt||order.user_id!==source.userId||order.product_id!==source.productId)
    throw new Error('paid_primary_snapshot_identity_mismatch');
  let entitlement=await one(db.from('entitlements').select('*').eq('user_id',source.userId).eq('product_id',source.productId));
  if(!entitlement&&source.productCode){
    entitlement=await one(db.from('entitlements').select('*').eq('user_id',source.userId)
      .eq('product_code',source.productCode).is('product_id',null));
  }
  const orderCollision=await one(db.from('entitlements').select('*').eq('order_id',source.orderId));
  const collision=orderCollision && orderCollision.id!==entitlement?.id ? orderCollision:null;
  if(collision && collision.user_id!==source.userId)throw new Error('paid_primary_foreign_order_collision');
  let subscription=source.subscriptionId
    ?await one(db.from('subscriptions_v2').select('*').eq('id',source.subscriptionId)):null;
  if(source.subscriptionId&&(!subscription||subscription.user_id!==source.userId||
      subscription.product_id!==source.productId||subscription.access_end_at!==source.resolvedSubscriptionEnd))
    throw new Error('paid_primary_resolved_target_changed');
  if(!subscription&&!source.subscriptionId&&Number((order.meta as JsonRecord|null)?.installment_count)>=2){
    const financial=await one(db.from('subscriptions_v2').select('*').eq('order_id',source.orderId)
      .eq('user_id',source.userId).eq('product_id',source.productId));
    if(financial&&(financial.meta as JsonRecord|null)?.model==='internal_installment')subscription=financial;
  }
  const {data:cleanup,error:cleanupError}=await db.from('subscriptions_v2').select('*')
    .eq('user_id',source.userId).eq('product_id',source.productId).eq('auto_renew',true);
  if(cleanupError)throw new Error('paid_primary_snapshot_unavailable');
  return {order,receipt,entitlement,subscription,collision_entitlement:collision,
    cleanup_subscriptions:(cleanup||[]).filter((row:JsonRecord)=>row.id!==source.subscriptionId)};
}
