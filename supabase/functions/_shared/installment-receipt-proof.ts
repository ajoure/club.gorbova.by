import { getBepaidCredsStrict, isBepaidCredsError, createBepaidAuthHeader } from './bepaid-credentials.ts';

/** Enrich only the exact UID from an authenticated, attempt-bound webhook.
 * Amounts are real provider facts; a subscription plan is never a receipt. */
export async function proveReplacementReceipt(db: any, received: any, tracking: string) {
  const uid=String(received?.uid||received?.id||'');
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(uid))throw new Error('repayment_receipt_uid_invalid');
  const complete=(tx:any)=>['successful','succeeded','settled'].includes(tx?.status)&&['payment','capture'].includes(tx?.type)
    &&Number.isSafeInteger(tx?.amount)&&tx.amount>0&&tx.currency==='BYN'
    &&typeof tx.paid_at==='string'&&Number.isFinite(Date.parse(tx.paid_at));
  let tx=received;
  if(!complete(tx)){
    const creds=await getBepaidCredsStrict(db);
    if(isBepaidCredsError(creds))throw new Error('repayment_receipt_provider_unavailable');
    let response:Response;
    try {response=await fetch(`https://gateway.bepaid.by/transactions/${encodeURIComponent(uid)}`,{
      method:'GET',headers:{Authorization:createBepaidAuthHeader(creds),Accept:'application/json'},signal:AbortSignal.timeout(15000)});}
    catch {throw new Error('repayment_receipt_provider_unavailable');}
    if(!response.ok)throw new Error('repayment_receipt_provider_unavailable');
    try {tx=(await response.json()).transaction;}catch {throw new Error('repayment_receipt_provider_unavailable');}
    // Signed webhook UID + exact GET response correlate the bank operation.
    // If the provider supplies tracking or any monetary fields twice, both must agree.
    if(tx?.uid!==uid||!['successful','succeeded','settled'].includes(tx?.status)
      ||!complete(tx)||["type","amount","currency","paid_at"].some(k=>received[k]!=null&&(k==='paid_at'?Date.parse(received[k])!==Date.parse(tx[k]):received[k]!==tx[k])))
      throw new Error('repayment_receipt_provider_mismatch');
  }
  if(tx.tracking_id!=null&&tx.tracking_id!==tracking)throw new Error('repayment_receipt_provider_mismatch');
  return {uid,amount:tx.amount,currency:tx.currency,paid_at:new Date(tx.paid_at).toISOString(),type:tx.type};
}
