import { describe,it,expect,vi } from 'vitest';
import { readRefundProviderProof } from '../../supabase/functions/_shared/refund-provider-preflight';
const payment={uid:'tx-synthetic',amount:663,currency:'BYN'};
describe('provider preflight is read-only and fail-closed',()=>{
 it('checks every unique provider subscription with at most five concurrent reads',async()=>{
  let active=0, peak=0;
  const ids=Array.from({length:23},(_,i)=>`sbs_${i}`);
  const fetcher=vi.fn().mockImplementation(async(url:string,init:RequestInit)=>{
   expect(init.method).toBe('GET');expect(init.body).toBeUndefined();
   active++;peak=Math.max(peak,active);
   await new Promise(resolve=>setTimeout(resolve,1));active--;
   const id=url.split('/').pop();
   return new Response(JSON.stringify(url.includes('/transactions/')
    ?{transaction:{uid:payment.uid,amount:66300,currency:'BYN',status:'successful'}}
    :{subscription:{id,state:id===ids[22]?'active':'completed'}}));
  });
  const proof=await readRefundProviderProof('Basic synthetic',payment,ids,fetcher);
  expect(proof.subscriptions).toHaveLength(23);expect(fetcher).toHaveBeenCalledTimes(24);
  expect(peak).toBeLessThanOrEqual(5);expect(proof.all_subscriptions_terminal).toBe(false);
  expect(proof.transaction.matches_payment).toBe(true);
 });
 it.each([{uid:'wrong',amount:66300,currency:'BYN'},{uid:payment.uid,amount:66301,currency:'BYN'},
  {uid:payment.uid,amount:66300,currency:'EUR'}])('preserves exact transaction guards: %j',async transaction=>{
  const fetcher=vi.fn().mockImplementation(async()=>new Response(JSON.stringify({transaction})));
  expect((await readRefundProviderProof('Basic synthetic',payment,[],fetcher)).transaction.matches_payment).toBe(false);
 });
 it('reads only GET and strips all customer/card data',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({transaction:{uid:payment.uid,amount:66300,currency:'BYN',status:'successful',customer:{email:'private'},credit_card:{token:'secret'}}})))
   .mockResolvedValueOnce(new Response(JSON.stringify({subscription:{id:'sbs_one',state:'completed',plan:{billing_cycles:2},customer:{email:'private'}}})));
  const proof=await readRefundProviderProof('Basic synthetic',payment,['sbs_one'],fetcher);
  expect(proof.transaction.matches_payment).toBe(true);expect(proof.all_subscriptions_terminal).toBe(true);
  expect(proof.transaction.refund_history_verified).toBe(false);
  expect(JSON.stringify(proof)).not.toMatch(/private|secret|Basic|customer|credit_card/);
  for(const [,init] of fetcher.mock.calls){ expect(init.method).toBe('GET');expect(init.body).toBeUndefined();expect(init.headers['Content-Type']).toBeUndefined(); }
 });
 it.each([{id:'sbs_one',state:'active'},{id:'wrong',state:'completed'},{id:'sbs_one',state:'expired'},{id:'sbs_one',state:'unknown'}])('does not call %j terminal',async subscription=>{
  const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({subscription})));
  // Return separate responses because each body is consumed once.
  fetcher.mockImplementation(async()=>new Response(JSON.stringify({subscription})));
  const proof=await readRefundProviderProof('Basic synthetic',payment,['sbs_one'],fetcher);
  expect(proof.all_subscriptions_terminal).toBe(false);
 });
 it('never interprets an HTTP error or absent subscriptions as proof',async()=>{
  const fetcher=vi.fn().mockImplementation(async()=>new Response('unavailable',{status:503}));
  expect((await readRefundProviderProof('Basic synthetic',payment,['sbs_one'],fetcher)).all_subscriptions_terminal).toBe(false);
  expect((await readRefundProviderProof('Basic synthetic',payment,[],fetcher)).all_subscriptions_terminal).toBe(false);
 });
});
