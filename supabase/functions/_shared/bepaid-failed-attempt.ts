import {sendChargeLifecycleNotification} from './charge-lifecycle-notifications.ts';
/** Provider evidence only; never initiates a payment or changes access. */
export async function handleBepaidFailedAttempt(db:any, sub:any, providerId:string, transaction:any, headers:Record<string,string>) {
 const uid=String(transaction?.uid||transaction?.id||'');
 const at=transaction?.created_at||transaction?.paid_at;
 const reply=(value:any,status=200)=>new Response(JSON.stringify(value),{status,headers:{...headers,'Content-Type':'application/json'}});
 if(!uid||transaction?.status!=='failed'||!at||!Number.isFinite(Date.parse(at))||!Number.isSafeInteger(transaction.amount)||transaction.amount<0)return reply({ok:false,status:'failure_evidence_requires_review'},202);
 const result=await db.rpc('record_bepaid_failed_attempt_v1',{p_sub:sub.id,p_provider:providerId,p_uid:uid,p_amount:transaction.amount,p_currency:transaction.currency,p_at:new Date(at).toISOString(),p_error:String(transaction.message||'charge_failed')});
 if(result.error||!result.data?.success)return reply({ok:false,status:'failure_write_requires_review'},202);
 if(!result.data.stale){
  const delivery=await sendChargeLifecycleNotification({supabase:db,event:'subscription_charge_failed',userId:sub.user_id,subscriptionV2Id:sub.id,providerSubscriptionId:providerId,transactionUid:uid,failureNotificationWindow:result.data.notification_day,productName:sub.products_v2?.name,tariffName:sub.tariffs?.name,amount:transaction.amount/100,currency:transaction.currency,errorMessage:transaction.message});
  if(delivery.deferred||delivery.telegram_error||delivery.email_error)return reply({ok:false,status:'failure_notification_retry'},503);
 }
 const closed=await db.from('payment_reconcile_queue').update({status:'materialized',processed_at:new Date().toISOString(),processed_order_id:sub.order_id,matched_order_id:sub.order_id,last_error:null}).eq('bepaid_uid',uid).in('status',['pending','error']);
 if(closed.error)return reply({ok:false,status:'failure_queue_retry'},503);
 return reply({ok:true,status:'failed_attempt_processed',stale:result.data.stale});
}
