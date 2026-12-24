import {getBepaidCredsStrict,isBepaidCredsError,createBepaidAuthHeader} from './bepaid-credentials.ts';
/** Only after atomic link reservation/cancelled local graph. Never retry a cancellation POST on uncertain outcome. */
export async function cancelReplacementProviders(db:any,linkId:string,providers:any[]) {
 const creds=await getBepaidCredsStrict(db);
 if(isBepaidCredsError(creds))throw Error('repayment_cancel_provider_unavailable');
 const auth=createBepaidAuthHeader(creds),terminal=new Set(['canceled','cancelled','failed','expired','completed','terminated']);
 for(const row of providers){
  if(row.provider!=='bepaid'||!row.provider_subscription_id)throw Error('repayment_cancel_provider_identity');
  const url=`https://api.bepaid.by/subscriptions/${encodeURIComponent(row.provider_subscription_id)}`;
  const read=async()=>{const r=await fetch(url,{headers:{Authorization:auth,Accept:'application/json'}});if(!r.ok)throw Error('repayment_cancel_unknown');const b=await r.json();return String(b.subscription?.state||b.state||'').toLowerCase();};
  let state=await read();
  if(!terminal.has(state)){
   const canceled=await fetch(url+'/cancel',{method:'POST',headers:{Authorization:auth,'Content-Type':'application/json',Accept:'application/json',RequestID:linkId},body:JSON.stringify({cancel_reason:'Confirmed replacement of unpaid installment schedule'})});
   if(!canceled.ok)throw Error('repayment_cancel_unknown');
   state=await read();
  }
  if(!terminal.has(state))throw Error('repayment_cancel_unknown');
  const saved=await db.from('provider_subscriptions').update({state,next_charge_at:null}).eq('id',row.id).eq('provider_subscription_id',row.provider_subscription_id).select('id');
  if(saved.error||saved.data?.length!==1)throw Error('repayment_cancel_unknown');
 }
 // A terminal mandate does not prove its last charge has been reconciled.
 // Keep this draft path closed until an independently reviewed recovery flow exists.
 if(providers.length)throw Error('repayment_cancel_requires_reconciliation');
 const ready=await db.rpc('finish_installment_replacement_cancel_v1',{p_link:linkId});
 if(ready.error||ready.data!==true)throw Error('repayment_cancel_unknown');
}
