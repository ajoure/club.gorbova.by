import {readFileSync} from 'node:fs';
import {describe,it,expect,vi} from 'vitest';
import {load} from './zg27-ingress-harness';
import {paymentCard} from '../../supabase/functions/_shared/bepaid-payment-card';
function fixture(mode='replacement',failure='') {
 const link='00000000-0000-4000-8000-000000000001',order='00000000-0000-4000-8000-000000000002',attempt='00000000-0000-4000-8000-000000000003';
 const rows:any[]=[{provider:'bepaid',provider_payment_id:'receipt',card_last4:null},{provider:'bepaid',provider_payment_id:'other',card_last4:null},{provider:'other',provider_payment_id:'receipt',card_last4:null}];
 const patches:any[]=[];const rpc=vi.fn(async()=>({data:{success:true,remaining_minor:1},error:failure==='rpc'?{message:'replacement_test',code:'P0001'}:null}));
 const db:any={rpc,from(table:string){let patch:any;const filters:any[]=[];const q:any={select:()=>q,insert:()=>q,in:()=>q,eq:(k:string,v:any)=>{filters.push([k,v]);return q;},update:(v:any)=>{patch=v;return q;},or:(v:string)=>{expect(v).toBe('card_last4.is.null,card_last4.eq.');return q;},maybeSingle:async()=>({data:table==='payment_links'?{user_id:'owner',meta:{repayment:{contract_version:1,original_order_id:order,preserves_purchase:true,changes_access:false,agreement_model:'historical_manual_installment',payment_type:'one_time',schedule_minor:[100]}}}:mode==='replacement'?{checkout_attempt_id:attempt,provider_dispatched_at:'2026-01-01'}:null,error:null}),then:(resolve:any,reject:any)=>{
 if(failure==='throw')return Promise.reject(Error('synthetic')).then(resolve,reject);
 if(patch && table==='payments_v2'){patches.push(patch);if(failure!=='update')for(const row of rows)if(filters.every(([k,v])=>row[k]===v)&&(row.card_last4===null||row.card_last4===''))Object.assign(row,patch);}
 return Promise.resolve({error:failure==='update'?{message:'synthetic'}:null}).then(resolve,reject);
 }};return q;}};
 const h=load('supabase/functions/_shared/existing-installment-webhook.ts',{'./bepaid-payment-card.ts':{paymentCard},'./installment-receipt-proof.ts':{proveReplacementReceipt:async()=>({uid:'receipt',amount:100,currency:'BYN',paid_at:'2026-01-01'})}});
 const input:any={supabase:db,body:{},subscription:{},rawTrackingId:`repayment:${link}:order:${order}:attempt:${attempt}`,transaction:{uid:'receipt',status:'successful',type:'payment',amount:100,currency:'BYN',paid_at:'2026-01-01'},upsertPayment:vi.fn(),corsHeaders:{}};
 return {rows,patches,rpc,input,call:()=>h.exports.handleExistingInstallmentRepaymentWebhook(input)};
}
describe('receipt-only optional card enrichment',()=>{
 it.each(['subscription','body','transaction'])('copies %s card after RPC to the exact receipt only',async source=>{
  const f=fixture();if(source==='body')f.rows[0].card_last4='';const card={last_4:'0042',brand:'master',token:'synthetic',holder:'synthetic'};
  if(source==='transaction')f.input.transaction.credit_card=card;else f.input[source].card=card;
  expect((await f.call()).status).toBe(200);expect(f.rpc).toHaveBeenCalledOnce();expect(f.rows[0]).toMatchObject({card_last4:'0042',card_brand:'mastercard'});expect(f.rows.slice(1).every(r=>r.card_last4===null)).toBe(true);expect(Object.keys(f.patches[0]).sort()).toEqual(['card_brand','card_last4']);
  f.input.subscription.card={last_4:'9999',brand:'visa'};await f.call();expect(f.rows[0].card_last4).toBe('0042');
 });
 it.each(['update','throw'])('does not alter receipt success on optional %s failure',async failure=>{const f=fixture('replacement',failure);f.input.body.card={last_4:'0042',brand:'belkart'};const r=await f.call();expect(r.status).toBe(200);expect(await r.json()).toMatchObject({success:true,remaining_minor:1});});
 it('does not update without card or after failed RPC',async()=>{const f=fixture();await f.call();expect(f.patches).toEqual([]);const bad=fixture('replacement','rpc');bad.input.body.card={last_4:'0042'};expect((await bad.call()).status).toBe(202);expect(bad.patches).toEqual([]);});
 it('enriches historical manual RPC receipt without changing its result',async()=>{const f=fixture('manual');f.input.transaction.credit_card={last_4:'0042',brand:'belcard'};expect((await f.call()).status).toBe(200);expect(f.rpc.mock.calls[0][0]).toBe('record_historical_manual_repayment_v1');expect(f.rows[0].card_brand).toBe('belkart');});
});

it('forwards card objects to repayment and covers orphan-link payment writes',()=>{
 const s=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');
 const dispatch=s.slice(s.indexOf('const dedicated = await handleExistingInstallmentRepaymentWebhook('),s.indexOf('const dedicated = await handleExistingInstallmentRepaymentWebhook(')+350);
 for(const field of ['body,','transaction,','subscription,'])expect(dispatch).toContain(field);
 const orphan=s.slice(s.indexOf('async function createOrderFromWebhook('));
 expect(orphan).toContain('...paymentCard(subscription?.card, body?.card, transaction?.credit_card)');
 expect(s).toContain('...paymentCard(subscription?.card, body?.card, transaction?.credit_card, paymentV2)');
});
