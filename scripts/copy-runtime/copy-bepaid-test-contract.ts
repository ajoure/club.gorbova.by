// Inert in Source; only the ref-guarded copy deployer binds this marker.
export const COPY_TEST_URL='__GORBOVA_COPY_API_URL__';
export const TEST_AMOUNT=100;
export const TEST_CURRENCY='BYN';
export function testTransaction(body:unknown){
 const input=body as any;
 let tx=input?.transaction;
 // Checkout and card-processing services have distinct documented envelopes.
 // Never infer test mode from a missing flag or accept inconsistent copies.
 if(!tx){
  const c=input?.checkout??input,p=c?.gateway_response?.payment;
  if(c?.test!==true || c?.transaction_type!=='payment' || !p ||
     c?.order?.amount!==TEST_AMOUNT || c?.order?.currency!==TEST_CURRENCY ||
     (p.test!==undefined&&p.test!==true) ||
     (p.tracking_id!==undefined&&p.tracking_id!==c.order.tracking_id) ||
     (c.status!==undefined&&c.status!==p.status))throw Error('test_checkout_required');
  tx={...p,test:true,tracking_id:c.order.tracking_id};
 }
 if(!tx || tx.test!==true || tx.amount!==TEST_AMOUNT || tx.currency!==TEST_CURRENCY || tx.type!=='payment')throw Error('test_transaction_required');
 if(typeof tx.tracking_id!=='string' || !/^copy-bepaid-qa-[a-f0-9]{32}$/.test(tx.tracking_id))throw Error('owned_tracking_required');
 if(typeof tx.uid!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(tx.uid))throw Error('uid_required');
 if(!['successful','failed','pending','incomplete','error'].includes(tx.status))throw Error('status_required');
 const h=tx.tracking_id.slice('copy-bepaid-qa-'.length);
 const run=[h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
 return {run,tracking:tx.tracking_id,uid:tx.uid,status:tx.status,amount:TEST_AMOUNT,currency:TEST_CURRENCY,test:true};
}
