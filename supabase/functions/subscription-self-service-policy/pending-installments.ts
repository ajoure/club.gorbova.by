// Server-only projection: no provider URL, bank identifier or raw metadata reaches the browser.
/* eslint-disable @typescript-eslint/no-explicit-any */
import {installmentFamilyBalance} from '../_shared/installment-payment-family.ts';
import {subscriptionKind,installmentMeta} from '../_shared/subscription-self-service.ts';
export interface PendingInstallmentCard { key:string; product_name:string; amount_cents:number; currency:string }
const pending=new Set(['pending','redirecting']);
const live=new Set(['active','trial','past_due']);
const closed=new Set(['canceled','cancelled','expired','superseded','expired_reentry']);
const uuid=(v:any)=>typeof v==='string' && /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
const time=(v:any)=>Number.isFinite(Date.parse(v))?Date.parse(v):NaN;
function orderId(p:any,subs:Map<string,any>) {return p.order_id || (uuid(p.meta?.order_id)?p.meta.order_id:null) || subs.get(p.subscription_v2_id)?.order_id;}
export function selectPendingInstallments(input:{userId:string;providers:any[];orders:any[];subscriptions:any[];payments:any[];products:any[];kinds:Map<string,string>;links?:any[];now?:number}):PendingInstallmentCard[] {
 const {userId,providers,orders,subscriptions,payments,products,kinds}=input;
 const ownSubs=new Map<string,any>(subscriptions.filter(x=>x.user_id===userId).map(x=>[x.id,x]));
 const ownOrders=new Map<string,any>(orders.filter(x=>x.user_id===userId).map(x=>[x.id,x]));
 const names=new Map<string,string>(products.map(x=>[x.id,x.name]));
 const cards=new Map<string,{created:number;id:string;card:PendingInstallmentCard}>();
 const candidates=[...providers];
 const candidateKinds=new Map(kinds);
 for(const link of input.links||[]) {
  const r=link.meta?.repayment,oid=r?.original_order_id;
  if(!r || !installmentMeta(link.meta) || !ownOrders.has(oid) || (link.user_id && link.user_id!==userId)
   || link.status!=='active' || (link.expires_at && (!Number.isFinite(time(link.expires_at)) || time(link.expires_at)<=(input.now??Date.now())))
   || (link.max_uses!=null && link.current_uses>=link.max_uses)
   || (r.checkout_state && r.checkout_state!=='draft') || ['completed','invalidated'].includes(r.state)
   || providers.some(p=>p.meta?.repayment?.payment_link_id===link.id || p.meta?.payment_link_id===link.id)) continue;
  const id=`link:${link.id}`;
  candidates.push({id,user_id:userId,order_id:oid,state:'pending',amount_cents:link.amount,currency:link.currency,created_at:link.created_at,
   meta:{repayment:{...r,payment_link_id:link.id}},unopened_link:true});
  candidateKinds.set(id,'installment');
 }
 for(const p of candidates) {
  if(p.user_id!==userId || !pending.has(p.state) || candidateKinds.get(p.id)!=='installment') continue;
  const repayment=Boolean(p.meta?.repayment);
  const sub=ownSubs.get(p.subscription_v2_id);
  if(p.subscription_v2_id && (!sub || (!repayment && closed.has(sub.status)))) continue;
  const oid=orderId(p,ownSubs),o=ownOrders.get(oid);
  if(!o || o.is_deleted || o.deleted_at || (repayment ? ['paid','canceled','cancelled','refunded','failed','completed','invalidated'].includes(o.status) : o.status!=='pending') || !names.get(o.product_id)) continue;
  if(providers.some(a=>a.id!==p.id && a.user_id===userId && live.has(a.state) &&
    (orderId(a,ownSubs)===oid || (p.subscription_v2_id && a.subscription_v2_id===p.subscription_v2_id)) &&
    (!repayment || ((a.meta?.repayment || ['active','trial'].includes(a.state)) && a.id!==p.meta.repayment.replaces_provider_row_id && a.provider_subscription_id!==p.meta.repayment.replaces_provider_subscription_id)))) continue;
  if(!repayment && orders.some(a=>a.user_id===userId && !a.is_deleted && a.product_id===o.product_id && a.status==='paid' && time(a.created_at)>time(o.created_at))) continue;
  if(repayment) {
   // Reuse the debt ledger's explicit parent-order/receipt proof, never product matching.
   try {
    const familyOrders=[...ownOrders.values()].map(row=>({...row,payments_v2:payments.filter(pay=>pay.user_id===userId && pay.order_id===row.id)}));
    if(installmentFamilyBalance({...o,payments_v2:payments.filter(pay=>pay.user_id===userId && pay.order_id===oid)},familyOrders,o.final_price).remainingMinor===0) continue;
   } catch { /* An unproven settlement must not hide an unpaid checkout. */ }
  }
  const link=p.meta?.repayment?.payment_link_id || p.meta?.payment_link_id;
  const attempt=p.meta?.checkout_attempt_id;
  if(payments.some(pay=>{
   if(pay.user_id!==userId || pay.is_deleted || pay.status!=='succeeded') return false;
   const m=pay.meta||{};
   const sameAttempt=Boolean(p.provider_subscription_id && [m.provider_subscription_id,m.bepaid_subscription_id,m.subscription_id,m.repayment?.provider_subscription_id].includes(p.provider_subscription_id))
    || Boolean(link && m.payment_link_id===link) || Boolean(attempt && m.checkout_attempt_id===attempt)
    || Boolean(p.meta?.tracking_id && m.tracking_id===p.meta.tracking_id);
   return sameAttempt || (!repayment && pay.order_id===oid);
  })) continue;
  if(!Number.isSafeInteger(p.amount_cents) || p.amount_cents<=0 || !/^[A-Z]{3}$/.test(p.currency||'') || !Number.isFinite(time(p.created_at))) continue;
  const key=repayment ? JSON.stringify(['repayment',o.id]) : JSON.stringify([o.product_id,o.tariff_id??null]);
  const previous=cards.get(key),created=time(p.created_at);
  if(previous && (previous.created>created || (previous.created===created && previous.id>=p.id))) continue;
  cards.set(key,{created,id:p.id,card:{key,product_name:names.get(o.product_id)!,amount_cents:p.amount_cents,currency:p.currency}});
 }
 return [...cards.values()].sort((a,b)=>b.created-a.created || b.id.localeCompare(a.id)).map(x=>x.card);
}
async function readAll(db:any,table:string,columns:string,userId?:string,originalOrderId?:string):Promise<any[]> {
 const out:any[]=[];
 for(let offset=0;;offset+=500) {
  let q=db.from(table).select(columns).order('id').range(offset,offset+499);
  if(userId) q=q.eq('user_id',userId);
  if(originalOrderId) q=q.eq('meta->repayment->>original_order_id',originalOrderId).eq('status','active');
  const r=await q;if(r.error || !Array.isArray(r.data)) throw new Error('pending_installments_unavailable');
  out.push(...r.data);if(r.data.length<500)return out;
 }
}
export async function listPendingInstallments(db:any,userId:string):Promise<PendingInstallmentCard[]> {
 const [providers,orders,subscriptions,payments,products]=await Promise.all([
  readAll(db,'provider_subscriptions','id,user_id,provider_subscription_id,order_id,subscription_v2_id,state,amount_cents,currency,created_at,meta',userId),
  readAll(db,'orders_v2','id,user_id,product_id,tariff_id,status,is_deleted,deleted_at,created_at,meta,currency,final_price,bepaid_subscription_id',userId),
  readAll(db,'subscriptions_v2','id,user_id,order_id,status',userId),
  readAll(db,'payments_v2','id,user_id,order_id,status,is_deleted,meta,amount,currency,provider,provider_payment_id,refunded_amount,transaction_type',userId),
  readAll(db,'products_v2','id,name'),
 ]);
 const links=[];
 for(const order of orders.filter(o=>!o.is_deleted && !o.deleted_at && !['paid','canceled','cancelled','refunded','failed','completed','invalidated'].includes(o.status))) links.push(...await readAll(db,'payment_links','id,user_id,status,expires_at,max_uses,current_uses,amount,currency,created_at,meta',undefined,order.id));
 const kinds=new Map<string,string>();
 for(const p of providers) if(pending.has(p.state)) kinds.set(p.id,await subscriptionKind(db,{providerId:p.provider_subscription_id,userId}));
 return selectPendingInstallments({userId,providers,orders,subscriptions,payments,products,kinds,links});
}
