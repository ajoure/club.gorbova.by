import {describe,it,expect} from 'vitest';
import {selectPendingInstallments} from '../../supabase/functions/subscription-self-service-policy/pending-installments';
function fixture(){
 const providers:any[]=[['spring','old','2026-03-01'],['summer-a','summer-a','2026-06-01'],['summer-b','summer-b','2026-06-20']].map(([id,order_id,created_at])=>({id,order_id,created_at,user_id:'owner',provider_subscription_id:`bank-${id}`,state:'redirecting',amount_cents:10000,currency:'BYN',meta:{}}));
 const orders:any[]=[['old','pending','2026-03-01'],['paid-later','paid','2026-04-01'],['summer-a','pending','2026-06-01'],['summer-b','pending','2026-06-20']].map(([id,status,created_at])=>({id,status,created_at,user_id:'owner',product_id:id.startsWith('summer')?'summer-product':'spring-product',tariff_id:'tariff',is_deleted:false}));
 return {userId:'owner',providers,orders,subscriptions:[] as any[],payments:[] as any[],products:[{id:'spring-product',name:'Синтетический курс А'},{id:'summer-product',name:'Синтетический курс Б'}],kinds:new Map(providers.map(p=>[p.id,'installment']))};
}
describe('current pending installment projection',()=>{
 it('excludes the older subsequently paid product and collapses two other orders into one card, without age cutoff',()=>{
  const f=fixture();f.providers.push({...f.providers[0],id:'spring-second',provider_subscription_id:'bank-spring-second'});f.kinds.set('spring-second','installment');
  f.providers[2].amount_cents=12500;
  const cards=selectPendingInstallments(f);expect(cards).toHaveLength(1);expect(cards[0].product_name).toBe('Синтетический курс Б');expect(cards[0].amount_cents).toBe(12500);
 });
 it('allows the linked past_due purchase while excluding only a different live mandate',()=>{const f=fixture();f.providers[2].subscription_v2_id='incomplete';f.subscriptions.push({id:'incomplete',user_id:'owner',order_id:'summer-b',status:'past_due',product_id:'summer-product',tariff_id:'tariff'});expect(selectPendingInstallments(f)).toHaveLength(1);});
 it('unrelated monthly drafts do not increase the expected one-card projection',()=>{const f=fixture();for(let i=0;i<100;i++){const p={...f.providers[2],id:`monthly-${i}`};f.providers.push(p);f.kinds.set(p.id,'monthly');}expect(selectPendingInstallments(f)).toHaveLength(1);});
 it.each(['monthly','unknown'])('does not turn %s into an installment',kind=>{const f=fixture();for(const id of f.kinds.keys())f.kinds.set(id,kind);expect(selectPendingInstallments(f)).toEqual([]);});
 it.each(['canceled','expired','active'])('does not show provider state %s',state=>{const f=fixture();f.providers.forEach(p=>p.state=state);expect(selectPendingInstallments(f)).toEqual([]);});
 it.each(['paid','failed','canceled','refunded'])('excludes order %s',status=>{const f=fixture();f.orders.forEach(o=>o.status=status);expect(selectPendingInstallments(f)).toEqual([]);});
 it('does not read another owner as a visible card',()=>{const f=fixture();f.providers.forEach(p=>p.user_id='other');expect(selectPendingInstallments(f)).toEqual([]);});
 it('removes a deleted order',()=>{const f=fixture();f.orders.forEach(o=>o.is_deleted=true);expect(selectPendingInstallments(f)).toEqual([]);});
 it.each(['canceled','expired','superseded'])('excludes linked %s subscriptions',status=>{const f=fixture();for(const p of f.providers){p.subscription_v2_id=p.id;f.subscriptions.push({id:p.id,user_id:'owner',status});}expect(selectPendingInstallments(f)).toEqual([]);});
 it('suppresses an older pending attempt when another provider mandate is live for its order',()=>{const f=fixture();for(const p of [...f.providers])f.providers.push({...p,id:`live-${p.id}`,state:'active'});expect(selectPendingInstallments(f)).toEqual([]);});
 it('excludes a successful payment of the attempt',()=>{const f=fixture();f.payments=f.providers.map(p=>({user_id:'owner',status:'succeeded',order_id:p.order_id,meta:{provider_subscription_id:p.provider_subscription_id}}));expect(selectPendingInstallments(f)).toEqual([]);});
 it('old original-order receipts do not hide an unpaid repayment attempt',()=>{const f=fixture();f.providers.forEach(p=>p.meta={repayment:{payment_link_id:'synthetic-link'}});f.payments=f.providers.map(p=>({user_id:'owner',status:'succeeded',order_id:p.order_id,meta:{}}));expect(selectPendingInstallments(f)).toHaveLength(3);});
 it('shows a partial repayment despite access, old receipts, old past_due mandate and later product purchase; hides it once active',()=>{
  const f=fixture();const p=f.providers[2];p.meta={repayment:{replaces_provider_row_id:'old-mandate',replaces_provider_subscription_id:'old-bank'}};p.subscription_v2_id='purchase';
  f.subscriptions.push({id:'purchase',user_id:'owner',status:'active'});
  f.orders.find(o=>o.id===p.order_id).status='partial';
  f.orders.push({...f.orders[2],id:'later-paid',status:'paid',created_at:'2026-07-01'});
  f.providers.push({...p,id:'old-mandate',provider_subscription_id:'old-bank',state:'past_due',meta:{}});
  f.payments.push({user_id:'owner',order_id:p.order_id,status:'succeeded',meta:{}});
  expect(selectPendingInstallments(f).some(c=>c.key.includes('repayment'))).toBe(true);
  p.state='active';expect(selectPendingInstallments(f)).toEqual([]);
 });
 it('deduplicates repayment by order, retaining distinct debts for the same product',()=>{
  const f=fixture();f.providers.slice(1).forEach(p=>p.meta={repayment:{}});expect(selectPendingInstallments(f)).toHaveLength(2);
 });
 it('hides a repayment settled by a proven child-order receipt',()=>{
  const f=fixture();const p=f.providers[2];p.meta={repayment:{}};
  const o=f.orders.find(o=>o.id===p.order_id);Object.assign(o,{status:'partial',currency:'BYN',final_price:100,bepaid_subscription_id:'mandate'});
  f.orders.push({...o,id:'child',status:'paid',meta:{parent_order_id:o.id,source:'bepaid_rebill',payment_flow:'bepaid_subscription_charge',materialized_from_payment_uid:'receipt'}});
  f.payments.push({id:'payment',user_id:'owner',order_id:'child',currency:'BYN',provider:'bepaid',provider_payment_id:'receipt',status:'succeeded',amount:100,meta:{}});
  expect(selectPendingInstallments(f).some(c=>c.key.includes('repayment'))).toBe(false);
 });
 it('shows an unopened repayment link and deduplicates it with a checkout for the order',()=>{
  const f:any=fixture();f.providers=[];f.links=[{id:'synthetic-link',user_id:null,status:'active',current_uses:0,max_uses:1,amount:2500,currency:'BYN',created_at:'2026-06-01',meta:{repayment:{original_order_id:'summer-b'}}}];
  f.orders.find((o:any)=>o.id==='summer-b').status='partial';
  expect(selectPendingInstallments(f)).toMatchObject([{amount_cents:2500}]);
  const card=JSON.stringify(selectPendingInstallments(f));expect(card).not.toContain('synthetic-link');
  f.providers=[{id:'checkout',provider_subscription_id:'bank',user_id:'owner',order_id:'summer-b',state:'redirecting',amount_cents:2500,currency:'BYN',created_at:'2026-06-02',meta:{repayment:{payment_link_id:'synthetic-link'}}}];f.kinds.set('checkout','installment');expect(selectPendingInstallments(f)).toHaveLength(1);
  f.providers[0].state='active';expect(selectPendingInstallments(f)).toEqual([]);
 });
 it.each(['expired','used','foreign','completed','invalidated','opened','monthly'])('excludes %s links',reason=>{
  const f:any=fixture();f.providers=[];const l:any={id:'synthetic',status:'active',amount:2500,currency:'BYN',created_at:'2026-06-01',current_uses:0,max_uses:1,meta:{repayment:{original_order_id:'summer-b'}}};f.links=[l];
  if(reason==='expired')l.expires_at='2020-01-01';if(reason==='used')l.current_uses=1;if(reason==='foreign')l.user_id='other';if(['completed','invalidated'].includes(reason))l.status=reason;if(reason==='opened')l.meta.repayment.checkout_state='ready';if(reason==='monthly')l.meta={};expect(selectPendingInstallments(f)).toEqual([]);
 });
 it('returns only the safe card fields, never provider metadata or links',()=>{const f=fixture();f.providers.forEach(p=>{p.redirect_url='https://synthetic.invalid';p.raw_data={private:'synthetic'};});const c=selectPendingInstallments(f)[0];expect(Object.keys(c).sort()).toEqual(['amount_cents','currency','key','product_name']);expect(JSON.stringify(c)).not.toContain('synthetic.invalid');expect(JSON.stringify(c)).not.toContain('bank-');});
});
