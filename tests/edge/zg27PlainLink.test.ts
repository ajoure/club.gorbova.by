import {describe,it,expect,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
vi.stubGlobal('crypto',webcrypto);
import {calculateInstallmentPlan as server} from '../../supabase/functions/_shared/calculate-installment-plan';
import {calculateInstallmentPlan as client} from '../../src/lib/calculateInstallmentPlan';
import {assertZg27Checkout} from '../../supabase/functions/_shared/zg27-checkout-guard';
import {recordFiniteInstallmentRounding} from '../../supabase/functions/_shared/finite-installment-progress';
import {ZG27_PRODUCT_ID as product,ZG27_TIERS} from '../../supabase/functions/_shared/zg27-policy';
import {readFileSync} from 'node:fs';
function fixture(staff=false,total=89000,count=3){
 const plan=server({total_amount_kopecks:total,selected_cycles:count,rounding_policy:'floor_to_kopeck'});
 const block={model:'bepaid_finite_subscription',provider:'bepaid',infinite:false,as_finite_subscription:true,
 selected_installment_months:count,billing_cycles:count,requested_total_byn:total/100,total_amount:total/100,
 per_payment_byn:plan.per_payment_kopecks/100,per_payment_amount:plan.per_payment_kopecks/100,per_payment_amount_byn:plan.per_payment_kopecks/100,
 effective_total_byn:plan.effective_total_kopecks/100,total_installment_amount:plan.effective_total_kopecks/100,
 rounding_mode:plan.rounding_mode,rounding_delta_byn:plan.rounding_delta_kopecks/100,interval_days:30,first_payment_delay_days:0};
 const offer={id:'offer',tariff_id:ZG27_TIERS.repeat.tariffId,amount:890,is_active:true,offer_type:'subscription',payment_method:'internal_installment',installment_count:3,
 tariffs:{id:ZG27_TIERS.repeat.tariffId,product_id:product,is_active:true,products_v2:{id:product,is_active:true,status:'active'}}};
 const link={id:'link',product_id:product,tariff_id:offer.tariff_id,offer_id:'offer',amount:plan.per_payment_kopecks,currency:'BYN',payment_type:'subscription',user_id:'buyer',created_by:staff?'editor':'buyer',status:'active',meta:{installment:block}};
 const state={debtTable:'',readError:false};
 const db={from(t:string){const q:any={select:()=>q,eq:()=>q,in:()=>q,limit:()=>q,maybeSingle:async()=>({data:t==='payment_links'?link:t==='tariff_offers'?offer:t===state.debtTable?{id:'old-debt'}:null,error:state.readError&&t==='orders_v2'?{message:'read failure'}:null})};return q},async rpc(n:string){return {data:n==='has_admin_section_access'?staff:{eligible:true,category:'repeat',policy_version:'zg27-v1'},error:null}}};
 return {link,block,db,state,input:{db,userId:'buyer',productId:product,tariffId:offer.tariff_id,offerId:'offer',amountMinor:link.amount,currency:'BYN',serverPaymentLinkId:'link',now:new Date('2026-12-24T12:00Z')}};
}
describe('ordinary ZG27 finite link',()=>{
 it.each([[89000,3,29666,-2],[89000,2,44500,0],[129000,3,43000,0],[129000,2,64500,0],[59333,2,29666,-1]])('floor %i/%i', (total,n,per,delta)=>{
  const input={total_amount_kopecks:total,selected_cycles:n,rounding_policy:'floor_to_kopeck' as const};
  expect(server(input)).toEqual(client(input));expect(server(input).per_payment_kopecks).toBe(per);expect(server(input).rounding_delta_kopecks).toBe(delta);
 });
 it('floor policy refuses sub-ruble payments',()=>expect(()=>server({total_amount_kopecks:100,selected_cycles:3,rounding_policy:'floor_to_kopeck'})).toThrow('at least 1 BYN'));
 it('other products keep existing whole-BYN calculation',()=>expect(server({total_amount_kopecks:89000,selected_cycles:3}).per_payment_kopecks).toBe(29700));
 it('public canonical offer becomes ordinary finite without amount mismatch',async()=>{const f=fixture();expect((await assertZg27Checkout(f.input) as any).amounts).toEqual([296.66,296.66,296.66])});
 it('staff-selected amount and N2 are bound to persisted link and editor RBAC',async()=>{const f=fixture(true,59333,2);expect((await assertZg27Checkout(f.input) as any).amounts).toEqual([296.66,296.66])});
 it('a buyer cannot claim a staff amount',async()=>{const f=fixture(false,59333,2);await expect(assertZg27Checkout(f.input)).rejects.toThrow()});
 it.each(['amount','selected_installment_months','per_payment_amount_byn','effective_total_byn','interval_days','first_payment_delay_days','billing_cycles','rounding_delta_byn'])('rejects altered %s',async k=>{const f=fixture();if(k==='amount')f.input.amountMinor++;else(f.block as any)[k]++;await expect(assertZg27Checkout(f.input)).rejects.toThrow()});
 it.each(['orders_v2','installment_payments','zg27_charge_claims'])('old debt/hold in %s blocks a generic new purchase',async table=>{const f=fixture(true,59333,2);f.state.debtTable=table;await expect(assertZg27Checkout(f.input)).rejects.toThrow('zg27_existing_debt_requires_owned_link')});
 it('debt read failure stays closed',async()=>{const f=fixture(true);f.state.readError=true;await expect(assertZg27Checkout(f.input)).rejects.toThrow('zg27_debt_check_unavailable')});
 it('rejects a different recipient',async()=>{const f=fixture();f.input.userId='stranger';await expect(assertZg27Checkout(f.input)).rejects.toThrow()});
 it('ordinary one-time staff amount uses the same server link proof',async()=>{const f=fixture(true);f.link.payment_type='one_time';f.link.amount=6500;f.input.amountMinor=6500;expect((await assertZg27Checkout(f.input) as any).amounts).toEqual([65])});
 it('no local graph is materialized by ordinary finite callback',()=>{const code=readFileSync('supabase/functions/bepaid-webhook/index.ts','utf8');expect(code).toContain("&& linkOrderMetaForInstallment.installment?.model !== 'bepaid_finite_subscription'")});
 it('rounding audit waits for actual receipts, ignores cycle-only completion, is stable on replay',async()=>{
  const f=fixture();const records:any[]=[];const db={from:()=>({upsert:async(row:any)=>{records.push(row);return {error:null}}})};const input={orderId:'order',productId:product,block:{...f.block,billing_cycles:3},paidMinor:29666,paidCount:1,paymentUid:'uid'};
  await recordFiniteInstallmentRounding(db,input);expect(records).toHaveLength(0);
  await recordFiniteInstallmentRounding(db,{...input,paidMinor:88998,paidCount:1});expect(records).toHaveLength(0);
  await recordFiniteInstallmentRounding(db,{...input,paidMinor:88998,paidCount:3});await recordFiniteInstallmentRounding(db,{...input,paidMinor:88998,paidCount:3,paymentUid:'replay'});
  expect(records).toHaveLength(2);expect(records[0].id).toBe(records[1].id);expect(records[0].meta.rounding_minor).toBe(2);
 });
});

it('the actual common checkout builds a finite bePaid N2 request for the persisted staff amount (mock provider only)',async()=>{
 const {load}=await import('./zg27-ingress-harness');
 const planModule=await import('../../supabase/functions/_shared/zg27-installments');
 const retry=await import('../../supabase/functions/_shared/installment-retry-policy');
 const notifications=await import('../../supabase/functions/_shared/charge-notification-policy');
 const orderMeta=await import('../../supabase/functions/public-checkout/installment-meta');
 const f=fixture(true,59333,2);let payload:any;let proposal:any;
 const db={rpc:f.db.rpc,from(table:string){if(['payment_links','tariff_offers'].includes(table))return f.db.from(table);let inserted=false;const q:any={select:()=>q,eq:()=>q,in:()=>q,limit:()=>q,
  insert:()=>{inserted=true;return q},update:()=>q,then:(resolve:any)=>Promise.resolve({error:null,data:null}).then(resolve),
  single:async()=>({data:{id:'sub'},error:null}),maybeSingle:async()=>({data:table==='products_v2'?{id:product,name:'Synthetic'}:table==='tariffs'?{id:ZG27_TIERS.repeat.tariffId,name:'Synthetic',access_days:30}:table==='profiles'?{id:'profile',email:'synthetic@example.invalid'}:null,error:null})};return q}};
 const h=load('supabase/functions/_shared/create-payment-checkout.ts',{
  './zg27-checkout-guard.ts':{assertZg27Checkout,Zg27CheckoutError:Error},'./zg27-installments.ts':planModule,
  './consultation-billing-policy.ts':{consultationBillingPolicy:()=>null},
  './referral-checkout-discount.ts':{resolveReferralCheckoutDiscount:async()=>({baseAmountMinor:29666,finalAmountMinor:29666}),referralDiscountMeta:()=>({})},
  './checkout-discounts.ts':{reserveCheckoutDiscounts:async()=>({creditPerChargeMinor:0,creditMinor:0,bonusMinor:0})},
  './bepaid-credentials.ts':{getBepaidCredsStrict:async()=>({test_mode:true,shop_id:123}),isBepaidCredsError:()=>false,createBepaidAuthHeader:()=> 'synthetic'},
  './pending-subscription-checkout.ts':{reusePendingSubscriptionCheckout:async()=>null},
  './pending-purchase.ts':{lookupPendingCheckout:async()=>null,claimPendingPurchase:async(_db:any,p:any)=>{proposal=p;return {order:{id:'order',...p},attemptId:'attempt'}},requestCheckoutProvider:async(_db:any,_id:any,fn:any)=>fn()},
  './subscription-conflict.ts':{classifySameProductState:async()=>({status:'ok',decision:'no_existing'})},
  './installment-retry-policy.ts':retry,'./charge-notification-policy.ts':notifications,
  './crm-routing.ts':{resolveOrderRouting:async()=>({ok:true,snapshot:{}})},
  './course-access-window.ts':{courseAccessEnd:()=>new Date('2027-04-30T21:00:00Z'),courseAccessSnapshot:()=>({})},
  './build-purchase-snapshot.ts':{buildPurchaseSnapshot:(x:any)=>x},'./access-alias-origin.ts':{resolvePublicReturnOrigin:()=> 'https://synthetic.invalid'},
 },{fetch:async(url:string,req:any)=>{expect(url).toBe('https://api.bepaid.by/subscriptions');payload=JSON.parse(req.body);throw Error('mock_provider_boundary');}});
 await h.exports.createPaymentCheckout({supabase:db,user_id:'buyer',product_id:product,tariff_id:f.input.tariffId,offer_id:'offer',amount:29666,currency:'BYN',payment_type:'subscription',meta_extra:{payment_link_id:'link',...orderMeta.buildFiniteInstallmentOrderMeta(f.block)}}).catch(()=>{});
 expect(payload).toBeDefined();expect(payload.plan.plan.amount).toBe(29666);expect(payload.plan.billing_cycles).toBe(2);expect(payload.plan.infinite).toBe(false);
 expect(proposal.meta.zg27_installment).toBeUndefined();expect(proposal.meta.installment.effective_total_byn).toBe(593.32);expect(h.effects).not.toHaveBeenCalled();
});
