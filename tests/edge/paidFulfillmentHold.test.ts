import {describe,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {finalizeComposablePurchase} from '../../supabase/functions/_shared/finalize-composable-purchase';
import {isPaidFulfillmentHold,paidFulfillmentHoldAck,paidFulfillmentHoldReason} from '../../supabase/functions/_shared/paid-fulfillment-hold';

describe('durable paid manual-review ACK',()=>{
 for(const reason of ['legacy_window_unproven','missing_projection'] as const){
  it('finalization preserves '+reason+' without a granted item or fulfilled state',async()=>{
   let invoked=0;
   const db:any={from:()=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:null,error:null})};return q;},
    functions:{invoke:async()=>{invoked++;return {data:paidFulfillmentHoldAck(reason),error:null};}}};
   for(let repeat=0;repeat<2;repeat++){
    const result=await finalizeComposablePurchase(db,{primaryOrderId:'order',paymentId:'receipt',source:'synthetic'});
    expect(result.state).toBe('manual_review');expect(result.reason).toBe(reason);
    expect(result.items).toEqual([{order_id:'order',role:'primary',state:'manual_review'}]);
    expect(result.manual_review).toBe(true);expect(result.ok).toBe(false);expect(result.accepted).toBe(true);
   }
   expect(invoked).toBe(2);
  });
  it('recognizes direct, 3DS and rebill holds but never success',()=>{
   const direct=paidFulfillmentHoldAck(reason);
   for(const body of [direct,{outcome:{kind:'manual_review',reason}},{grant_result:direct}]){
    expect(isPaidFulfillmentHold(body)).toBe(true);expect(paidFulfillmentHoldReason(body)).toBe(reason);
    const ack=paidFulfillmentHoldAck(paidFulfillmentHoldReason(body));
    expect(ack.accepted).toBe(true);expect(ack).not.toHaveProperty('success');
   }
   expect(isPaidFulfillmentHold({kind:'committed',reason})).toBe(false);
   expect(isPaidFulfillmentHold({success:true,already_fulfilled:true})).toBe(false);
  });
 }
 it('finalizes a confirmed normal grant independently of durable holds',async()=>{
  const db:any={from:()=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:null,error:null})};return q;},
   functions:{invoke:async()=>({data:{success:true},error:null})}};
  const result=await finalizeComposablePurchase(db,{primaryOrderId:'order',source:'synthetic'});
  expect(result.state).toBe('not_grouped');expect(result.items[0].state).toBe('granted');
 });
 it('wires every bePaid consumer to HTTP200 hold ACK before any downstream success',()=>{
  const source=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');
  expect((source.match(/if\(isPaidFulfillmentHold\(/g)||[]).length).toBe(6);
  const writer=readFileSync('supabase/functions/grant-access-for-order/index.ts','utf8');
  const notify=writer.slice(writer.indexOf('const notifyEligible'),writer.indexOf('if (notifyEligible)'));
  expect(notify).toContain("'manual_review'");
  const commit=writer.indexOf("if(commit.kind==='manual_review')");
  expect(commit).toBeGreaterThan(0);expect(commit).toBeLessThan(writer.indexOf('const projection = await dispatchPaidFulfillment'));
 });
});
