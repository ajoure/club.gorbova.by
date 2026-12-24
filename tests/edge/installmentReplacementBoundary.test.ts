import {describe,it,expect,vi} from 'vitest';
import {load} from './zg27-ingress-harness';
import {RepaymentPlanError} from '../../supabase/functions/_shared/installment-repayment-plan';
import {handleExistingInstallmentRepaymentWebhook} from '../../supabase/functions/_shared/existing-installment-webhook';

const orderId='00000000-0000-4000-8000-000000000001';
const linkId='00000000-0000-4000-8000-000000000002';
function fixture(){
 const owned:any={order_id:orderId,remaining_minor:86000,schedule_minor:[43000,43000],state:'ready',provider_subscription_id:null,interval_days:30,checkout_attempt_id:null};
 const link:any={id:linkId,user_id:'buyer',amount:43000,status:'active',url_token:'synthetic',meta:{repayment:{
  contract_version:1,replacement_v1:true,original_order_id:orderId,subscription_v2_id:'sub',agreement_model:'historical_manual_installment',
  preserves_purchase:true,changes_access:false,payment_type:'subscription',schedule_minor:[43000,43000],remaining_minor:86000,
  fingerprint:'before-atomic-cancel',checkout_state:'draft',interval_days:30}}};
 const context:any={order:{id:orderId,user_id:'buyer',profile_id:'profile'},sub:{id:'sub'},agreement:{model:'historical_manual_installment'},
  fingerprint:'changed-by-atomic-cancel',balance:{remainingMinor:86000,paidCount:1},liveProviders:[]};
 const effects:any[]=[];
 const db:any={from(table:string){let mutation:any;const result=()=>({error:null,data:table==='installment_replacement_links'?owned:
  table==='profiles'?{email:'synthetic@example.invalid',full_name:'Synthetic'}:table==='payment_links'?{id:linkId,meta:link.meta}:null});
  const q:any={select(){return q;},eq(){return q;},is(){return q;},filter(){return q;},
   update(value:any){mutation=value;effects.push([table,value]);if(table==='payment_links'&&value.meta)link.meta=value.meta;
    if(table==='installment_replacement_links')Object.assign(owned,value);return q;},insert(value:any){effects.push([table,value]);return q;},
   maybeSingle:async()=>result(),then(resolve:any){return Promise.resolve(mutation&&table==='installment_replacement_links'?{data:[{link_id:linkId}],error:null}:result()).then(resolve);}};
  return q;}};
 const fetch=vi.fn(async(_url:string,_options:any)=>new Response(JSON.stringify({subscription:{id:'new-provider',checkout_url:'https://checkout.bepaid.by/synthetic'}}),{status:200}));
 const h=load('supabase/functions/_shared/existing-installment-checkout.ts',{
  './payment-checkout-lifetime.ts':{isPaymentCheckoutAlive:()=>true,paymentCheckoutExpiresAt:()=> '2027-01-01'},
  './bepaid-credentials.ts':{getBepaidCredsStrict:async()=>({shop_id:'1',test_mode:true}),isBepaidCredsError:()=>false,createBepaidAuthHeader:()=> 'synthetic'},
  './installment-repayment-plan.ts':{RepaymentPlanError},'./installment-repayment-context.ts':{loadInstallmentRepaymentContext:async()=>context}}, {fetch});
 const call=()=>h.exports.createExistingInstallmentCheckout({supabase:db,link,origin:'https://synthetic.invalid'});
 return{owned,link,context,db,effects,fetch,call};
}
describe('owned installment replacement checkout/webhook',()=>{
 it('creates finite historical replacement only after service ownership, binds provider once and reuses checkout',async()=>{
  const f=fixture();expect(await f.call()).toMatchObject({success:true,reused:false});
  expect(f.fetch).toHaveBeenCalledOnce();expect(f.owned.provider_subscription_id).toBe('new-provider');
  const body=JSON.parse(f.fetch.mock.calls[0][1].body);
  expect(body.plan).toMatchObject({infinite:false,billing_cycles:2,plan:{amount:43000,interval:30}});
  expect(f.effects.filter(([t])=>t==='provider_subscriptions')).toHaveLength(1);
  expect(await f.call()).toMatchObject({reused:true});expect(f.fetch).toHaveBeenCalledOnce();
 });
 it.each(['live_provider','auto_renew'])('rejects %s before any database mutation or provider call',async(kind)=>{
  const context={order:{id:orderId},sub:{auto_renew:kind==='auto_renew'},liveProviders:kind==='live_provider'?[{id:'old-bank'}]:[]};
  const rpc=vi.fn(()=>{throw Error('mutation forbidden');}),from=vi.fn(()=>{throw Error('mutation forbidden');});
  const h=load('supabase/functions/_shared/installment-repayment-link.ts',{
   './installment-repayment-context.ts':{loadInstallmentRepaymentContext:async()=>context,quoteInstallmentRepayment:()=>({fingerprint:'same'})},
   './installment-repayment-plan.ts':{RepaymentPlanError}});
  await expect(h.exports.handleInstallmentRepaymentLink({rpc,from},'staff',{action:'create',order_id:orderId,expected_fingerprint:'same',payment_type:'one_time'})).rejects.toThrow(kind==='live_provider'?'repayment_live_mandate_requires_reconciliation':'repayment_auto_renew_requires_review');
  expect(rpc).not.toHaveBeenCalled();expect(from).not.toHaveBeenCalled();expect(h.effects).not.toHaveBeenCalled();
 });
 it('rejects a forged replacement flag without a service-owned registry row before provider calls',async()=>{
  const f=fixture(),from=f.db.from;f.db.from=(table:string)=>table==='installment_replacement_links'?{select(){return this;},eq(){return this;},maybeSingle:async()=>({data:null,error:null})}:from(table);
  await expect(f.call()).rejects.toThrow('repayment_ownership_unproven');expect(f.fetch).not.toHaveBeenCalled();
 });
 it.each(['unknown','cancel_pending'])('never dispatches checkout in %s state even with a reusable URL',async(state)=>{
  const f=fixture();f.owned.state=state;Object.assign(f.link.meta.repayment,{checkout_state:'ready',checkout_url:'https://checkout.bepaid.by/synthetic',checkout_created_at:new Date().toISOString()});
  await expect(f.call()).rejects.toThrow('repayment_ownership_unproven');expect(f.fetch).not.toHaveBeenCalled();
 });
 it('checks original buyer, schedule, and fresh ledger before returning a cached checkout',async()=>{
  for(const change of [(f:any)=>f.context.balance.remainingMinor=42999,(f:any)=>f.context.order.user_id='other',
   (f:any)=>f.link.meta.repayment.schedule_minor=[40000,40000],(f:any)=>f.link.meta.repayment.payment_type='one_time',(f:any)=>f.link.meta.repayment.interval_days=1]){
   const f=fixture();change(f);await expect(f.call()).rejects.toThrow();expect(f.fetch).not.toHaveBeenCalled();
  }
 });
 it('holds a missing provider response indefinitely and does not retry POST',async()=>{
  const f=fixture();f.fetch.mockRejectedValueOnce(Error('timeout'));
  await expect(f.call()).rejects.toThrow('repayment_provider_transport_error');expect(f.owned.state).toBe('unknown');
  await expect(f.call()).rejects.toThrow('repayment_ownership_unproven');expect(f.fetch).toHaveBeenCalledOnce();
 });
 it('routes owned receipts to the atomic original-order RPC even if editable replacement marker is removed',async()=>{
  const f=fixture();delete f.link.meta.repayment.replacement_v1;
  const rpc=vi.fn(async()=>({data:{success:true,remaining_minor:43000},error:null}));f.db.rpc=rpc;
  const generic=vi.fn(()=>{throw Error('generic payment/grant forbidden');});
  const input={supabase:f.db,body:{},rawTrackingId:`repayment:${linkId}:order:${orderId}`,subscription:{id:'new-provider'},
   transaction:{uid:'synthetic-paid',status:'successful',type:'payment',amount:43000,currency:'BYN',paid_at:'2026-12-24T10:00:00Z'},upsertPayment:generic,corsHeaders:{}};
  expect((await handleExistingInstallmentRepaymentWebhook(input)).status).toBe(200);
  expect(rpc).toHaveBeenCalledExactlyOnceWith('record_installment_replacement_receipt_v1',{p_link:linkId,p_uid:'synthetic-paid',p_amount:43000,p_currency:'BYN',p_paid_at:'2026-12-24T10:00:00Z',p_provider_subscription:'new-provider',p_next_charge_at:null});
  for(const patch of [{status:'authorized'},{type:'refund'},{type:'void'}])await handleExistingInstallmentRepaymentWebhook({...input,transaction:{...input.transaction,...patch}});
  expect(rpc).toHaveBeenCalledOnce();expect(generic).not.toHaveBeenCalled();
 });
});
