import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {atomicPaidFulfillment} from '../../supabase/functions/_shared/paid-fulfillment-owner';
import {finalizeComposablePurchase} from '../../supabase/functions/_shared/finalize-composable-purchase';
it('finalizer propagates canonical owner and subscription through success and duplicate callback',async()=>{
 let calls=0,primaryWrites=0,outboxWrites=0,inlineExternal=0;
 const db:any={from:()=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:null,error:null})};return q;},
  functions:{invoke:async()=>{
   if(calls++===0){primaryWrites++;outboxWrites++;}
   return {data:{success:true,subscription_id:'canonical-sub',paid_fulfillment:{owner:'paid_primary',operation_id:'op',kind:calls===1?'committed':'replay',subscription_id:'canonical-sub'}},error:null};
  }}};
 for(let i=0;i<10;i++){
  const finalized=await finalizeComposablePurchase(db,{primaryOrderId:'order',paymentId:'receipt',source:'synthetic'});
  expect(finalized.subscription_id).toBe('canonical-sub');
  expect(atomicPaidFulfillment(finalized)?.kind).toBe(i===0?'committed':'replay');
  if(!atomicPaidFulfillment(finalized))inlineExternal++;
 }
 expect(primaryWrites).toBe(1);expect(outboxWrites).toBe(1);expect(inlineExternal).toBe(0);
});
it('all inline GetCourse and subscription fallback paths exclude atomic-owned callbacks while finance schedule stays',()=>{
 const source=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');
 expect(source).toContain('if (!atomicPrimaryOwned && getcourseOfferId && orderV2)');
 expect(source).toContain("if (!atomicPrimaryOwned && getcourseOfferId && grantOutcome === 'ok')");
 expect(source).toContain('if (!atomicPrimaryOwned && getcourseOfferId && customerEmail)');
 expect(source).toContain('if (!atomicPrimaryOwned && !grantedSubscriptionV2Id && linkOrder?.id)');
 expect(source).toContain('if (!atomicPrimaryOwned && !installmentSubV2Id)');
 expect(source).toContain('if (installmentSubV2Id)');
 expect(source).toContain('const scheduleResult = await generateInstallmentSchedule');
 expect(source).toContain('providerSyncPatch.payment_token');
 const index=readFileSync('supabase/functions/grant-access-for-order/index.ts','utf8');
 expect(index).toContain('if (notifyEligible && !outcome.paid_fulfillment)');
});
