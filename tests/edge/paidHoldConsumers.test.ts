import {it,expect,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import * as holds from '../../supabase/functions/_shared/paid-fulfillment-hold';
import {loadText} from './zg27-ingress-harness';
const reasons=['legacy_window_unproven','missing_projection','receipt_identity_mismatch'];
for(const reason of reasons)it('actual scheduled handler keeps '+reason+' terminal without activating or retrying',async()=>{
 const patches:any[]=[];let grants=0;let state='scheduled';
 const candidate={id:'scheduled',order_id:'order',activation_attempts:0};
 const db:any={from:()=>{let patch:any;const q:any={select:()=>q,eq:()=>q,not:()=>q,in:()=>q,lte:()=>q,limit:()=>q,order:()=>q,update:(value:any)=>{patch=value;return q;},maybeSingle:async()=>{patches.push(patch);state=patch.status;return {data:{id:candidate.id},error:null};},then:(resolve:any)=>{if(patch){patches.push(patch);state=patch.status;return resolve({error:null});}return resolve({data:state==='scheduled'?[candidate]:[],error:null});}};return q;},functions:{invoke:async()=>{grants++;return {data:holds.paidFulfillmentHoldAck(reason),error:null};}}};
 const source=readFileSync('supabase/functions/activate-scheduled-product-access/index.ts','utf8');
 const h=loadText(source,{'npm:@supabase/supabase-js@2':{createClient:()=>db},'../_shared/cors.ts':{corsHeaders:{}},'../_shared/paid-fulfillment-hold.ts':holds});
 const request=()=>new Request('https://synthetic.invalid',{method:'POST',headers:{Authorization:'Bearer synthetic-not-secret'},body:'{}'});
 expect((await h.handler(request())).status).toBe(200);expect(state).toBe('manual_review');
 expect(patches.some(p=>p.status==='activated'||p.activated_at)).toBe(false);expect(grants).toBe(1);
 await h.handler(request());expect(grants).toBe(1);
});
for(const [file,variable,next] of [
 ['admin-manual-charge','grantResult',"          console.log('Access grant result:'"],
 ['bepaid-create-token','grantRes','        const grantSucceeded ='],
 ['admin-historical-manual-installment','result','    const {data:readback'],
] as const)it('real '+file+' hold branch ACKs before downstream side effects',async()=>{
 const source=readFileSync('supabase/functions/'+file+'/index.ts','utf8');
 const start=source.indexOf('if(!'+variable+'.error&&isPaidFulfillmentHold(');
 const end=source.indexOf(next,start);expect(start).toBeGreaterThan(0);expect(end).toBeGreaterThan(start);
 const effect=vi.fn();
 const h=loadText('Deno.serve(async()=>{'+source.slice(start,end)+';effect();return new Response("wrong")})',{},
 {...holds,[variable]:{data:holds.paidFulfillmentHoldAck('receipt_identity_mismatch'),error:null},payment:{id:'payment'},order:{id:'order'},orderNumber:'TEST',user:{id:'staff'},user_id:'buyer',product_id:'product',tariff_id:'tariff',product:{name:'Synthetic'},tariff:{name:'Synthetic'},amount:25000,description:'synthetic',chargeResult:{uid:'uid'},paymentMethod:{brand:'synthetic',last4:'0000'},supabase:{from:()=>({insert:async()=>({error:null})})},corsHeaders:{},json:(body:any,status=200)=>new Response(JSON.stringify(body),{status}),effect});
 const response=await h.handler(new Request('https://synthetic.invalid'));expect(response.status).toBe(200);
 expect((await response.json()).manual_review).toBe(true);expect(effect).not.toHaveBeenCalled();
});
it('known receipts are passed through webhook standard and3DS and do not inherit oldest clock',()=>{
 const webhook=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');
 expect(webhook).toContain('paymentId:subPayResult.id');expect(webhook).toContain('paymentId:paymentV2.id');
 const grant=readFileSync('supabase/functions/grant-access-for-order/index.ts','utf8');
 expect(grant).toContain('confirmedPaidAt = groupedReceipt?.paid_at');expect(grant).toContain('paymentId:_body.paymentId');
});

it('actual import grant adapter preserves hold and passes current receipt',async()=>{
 const invoke=vi.fn(async(...args:any[])=>({data:holds.paidFulfillmentHoldAck('receipt_identity_mismatch'),error:null}));
 const source=readFileSync('supabase/functions/bepaid-auto-process/index.ts','utf8').replace('async function grantCanonicalAccess(','export async function grantCanonicalAccess(');
 const h=loadText(source,{'../_shared/paid-fulfillment-hold.ts':holds});
 expect(await h.exports.grantCanonicalAccess({functions:{invoke}},'order',30,'current')).toMatchObject({manual_review:true});
 expect(invoke.mock.calls[0][1].body.paymentId).toBe('current');
});
for(const file of ['admin-reconcile-processing-payments','erip-reconcile-pending'] as const)it('actual '+file+' hold leaves confirmed payment separate from access and stops downstream',async()=>{
 const source=readFileSync('supabase/functions/'+file+'/index.ts','utf8');
 const start=source.indexOf('if(!grant.error&&isPaidFulfillmentHold(grant.data))');
 const end=source.indexOf('continue;}',start)+10;expect(start).toBeGreaterThan(0);
 const effects=vi.fn(),updates:any[]=[],results:any[]=[];
 const h=loadText('Deno.serve(async()=>{for(const unused of [1]){'+source.slice(start,end)+';effects();}return new Response(JSON.stringify(results))})',{},
 {...holds,grant:{data:holds.paidFulfillmentHoldAck('receipt_identity_mismatch'),error:null},payment:{id:'payment'},uid:'uid',results,effects,
 supabase:{from:()=>({update:(patch:any)=>{updates.push(patch);return {eq:async()=>({error:null})};}})}});
 expect((await h.handler(new Request('https://synthetic.invalid'))).status).toBe(200);expect(effects).not.toHaveBeenCalled();
 if(file==='erip-reconcile-pending')expect(updates).toEqual([{status:'manual_review',last_error:'receipt_identity_mismatch',next_retry_at:null}]);
 else expect(results[0]).toMatchObject({action:'manual_review',payment_status:'succeeded'});
});
it('supplied current receipt lookup cannot fall back to the oldest receipt',async()=>{
 const {resolvePaidReceiptForOrder}=await import('../../supabase/functions/grant-access-for-order/paid_primary_snapshot');
 const current='00000000-0000-4000-8000-000000000002',old='00000000-0000-4000-8000-000000000001';
 for(const exists of [true,false]){
  const filters:any[]=[];let ordered=false;
  const db:any={from:()=>{const q:any={select:()=>q,eq:(key:string,value:any)=>{filters.push([key,value]);return q;},order:()=>{ordered=true;return q;},limit:()=>q,maybeSingle:async()=>({data:exists?{id:current,order_id:'order',paid_at:'2026-12-17T00:00:00Z'}:null,error:null})};return q;}};
  const receipt=await resolvePaidReceiptForOrder(db,'order',current);
  expect(receipt?.id??null).toBe(exists?current:null);expect(filters).toContainEqual(['id',current]);
  expect(filters).not.toContainEqual(['id',old]);expect(ordered).toBe(false);
 }
});
