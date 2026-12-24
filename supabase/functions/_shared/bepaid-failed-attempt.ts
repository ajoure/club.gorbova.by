import {sendChargeLifecycleNotification} from './charge-lifecycle-notifications.ts';
/** Provider evidence only; never initiates a payment or changes access. */
export function unprovenLegacyFailureRecovery(sub:any,rebillHandled:boolean,grantOutcome:string,result:any,finiteInstallment=false){
 return !!(!finiteInstallment&&sub.status==='past_due'&&sub.meta?.last_failed_transaction_uid&&!rebillHandled&&grantOutcome==='ok'&&(result?.already_fulfilled===true||result?.already_granted===true));
}
export function failedAttemptRecoveryPatch(sub:any,grantOutcome:string,finalCycle:boolean,result?:any,finiteInstallment=false){
 return sub.status==='past_due'&&sub.meta?.last_failed_transaction_uid&&grantOutcome==='ok'&&!finalCycle&&!unprovenLegacyFailureRecovery(sub,false,grantOutcome,result,finiteInstallment)?{status:'active'}:{};
}
export function guardFailedAttemptRecovery(query:any,sub:any,patch:any){
 return patch.status==='active'&&sub.meta?.last_failed_transaction_uid?query.eq('meta->>last_failed_transaction_uid',sub.meta.last_failed_transaction_uid):query;
}
export async function handleBepaidFailedAttempt(db:any, sub:any, providerId:string, transaction:any, headers:Record<string,string>) {
 const uid=String(transaction?.uid||transaction?.id||'');
 const at=transaction?.created_at||transaction?.paid_at;
 const amountKnown=transaction?.amount!=null;
 const numeric=typeof transaction?.amount==='number'||(typeof transaction?.amount==='string'&&/^\d+$/.test(transaction.amount));
 const amount=amountKnown?(numeric?Number(transaction.amount):NaN):0;
 const reply=(value:any,status=200)=>new Response(JSON.stringify(value),{status,headers:{...headers,'Content-Type':'application/json'}});
 if(!uid||typeof transaction?.currency!=='string'||!/^([A-Z]{3})$/.test(transaction.currency)||transaction?.status!=='failed'||!at||!Number.isFinite(Date.parse(at))||!Number.isSafeInteger(amount)||amount<0||['refund','void','chargeback'].includes(String(transaction?.type||'').toLowerCase()))return reply({ok:false,status:'failure_evidence_requires_review'},202);
 const result=await db.rpc('record_bepaid_failed_attempt_v1',{p_sub:sub.id,p_provider:providerId,p_uid:uid,p_amount:amount,p_amount_known:amountKnown,p_currency:transaction.currency,p_at:new Date(at).toISOString(),p_error:String(transaction.message||'charge_failed')});
 if(result.error||!result.data?.success)return reply({ok:false,status:'failure_write_requires_review'},(result.error?.code==='P0001'||String(result.error?.code||'').startsWith('22'))?202:503);
 let deliveryReview=false;
 if(!result.data.stale){
  const delivery=await sendChargeLifecycleNotification({supabase:db,event:result.data.finite?'installment_charge_failed':'subscription_charge_failed',userId:sub.user_id,subscriptionV2Id:sub.id,providerSubscriptionId:providerId,transactionUid:uid,failureNotificationWindow:new Date().toISOString().slice(0,10),productName:sub.products_v2?.name,tariffName:sub.tariffs?.name,amount:amount/100,currency:transaction.currency,errorMessage:transaction.message});
  deliveryReview=delivery.delivery_requires_review===true;
  if(delivery.deferred||delivery.telegram_error||delivery.email_error)return reply({ok:false,status:'failure_notification_retry'},503);
 }
 const closed=await db.from('payment_reconcile_queue').update({status:'materialized',processed_at:new Date().toISOString(),processed_order_id:result.data.processed_order_id||sub.order_id,matched_order_id:result.data.processed_order_id||sub.order_id,last_error:deliveryReview?'notification_delivery_requires_review':null}).eq('bepaid_uid',uid).in('status',['pending','error']).select('id');
 if(closed.error)return reply({ok:false,status:'failure_queue_retry'},503);
 if(!closed.data?.length){
  const existing=await db.from('payment_reconcile_queue').select('status').eq('bepaid_uid',uid).maybeSingle();
  if(existing.error||!['materialized','completed'].includes(existing.data?.status))return reply({ok:false,status:'failure_queue_retry'},503);
 }
 return reply({ok:true,status:'failed_attempt_processed',stale:result.data.stale});
}
