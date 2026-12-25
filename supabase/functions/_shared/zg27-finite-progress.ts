import { loadInstallmentPaymentFamily } from './installment-payment-family-context.ts';
import { repaymentBalance } from './installment-repayment-plan.ts';
import { recordFiniteInstallmentRounding } from './finite-installment-progress.ts';
/** Repairable local progress, shared by first delivery and settled-UID replay. No bank calls. */
export async function syncZg27FiniteProgress(db: any, orderId: string, paymentUid: string, providerId: string): Promise<boolean> {
  const {data: root,error} = await db.from('orders_v2')
    .select('id,user_id,product_id,tariff_id,currency,bepaid_subscription_id,is_deleted,meta,updated_at')
    .eq('id',orderId).maybeSingle();
  if(error) throw Error('finite_progress_read_failed');
  const b=root?.meta?.installment;
  if(!root || root.product_id !== 'e71c0dbb-baf2-4b6c-a950-bf0f728708af' || b?.rounding_mode !== 'floor_to_kopeck') return false;
  if(root.is_deleted || b.model !== 'bepaid_finite_subscription' || b.original_order_id !== root.id
    || !providerId || (root.bepaid_subscription_id ?? root.meta.bepaid_subscription_id) !== providerId) throw Error('finite_progress_binding_invalid');
  const family=await loadInstallmentPaymentFamily(db,root);
  const receipt=family.payments.find(p=>p.provider==='bepaid' && p.provider_payment_id===paymentUid && p.status==='succeeded' && !p.is_deleted);
  if(!receipt) throw Error('finite_progress_receipt_missing');
  const balance=repaymentBalance({orderId:root.id,userId:root.user_id,currency:root.currency,total:b.effective_total_byn,
    payments:family.payments.map(p=>({...p,order_id:root.id}))});
  await recordFiniteInstallmentRounding(db,{orderId:root.id,productId:root.product_id,block:b,
    paidMinor:balance.paidMinor,paidCount:balance.paidCount,paymentUid});
  const cycles=Number(b.billing_cycles),complete=balance.paidMinor===Math.round(Number(b.effective_total_byn)*100) && balance.paidCount===cycles;
  const progress={...(root.meta.installment_progress||{}),model:'bepaid_finite_subscription',billing_cycles:cycles,
    paid_billing_cycles:balance.paidCount,remaining_cycles:Math.max(0,cycles-balance.paidCount),remaining_billing_cycles:Math.max(0,cycles-balance.paidCount),
    per_payment_byn:Number(b.per_payment_byn),effective_total_byn:Number(b.effective_total_byn),paid_total_byn:balance.paidMinor/100,
    remaining_total_byn:balance.remainingMinor/100,currency:root.currency,status:complete?'completed':'active',source:'verified_receipts',
    last_provider_payment_uid:paymentUid,next_charge_at:complete?null:root.meta.installment_progress?.next_charge_at??null,
    provider_subscription_id:providerId,updated_at:new Date().toISOString()};
  // Compare-and-swap prevents a concurrent receipt/grant metadata update being overwritten.
  const result=await db.from('orders_v2').update({meta:{...root.meta,installment_progress:progress}})
    .eq('id',root.id).eq('updated_at',root.updated_at).select('id').maybeSingle();
  if(result.error || !result.data) throw Error('finite_progress_write_failed');
  return true;
}
