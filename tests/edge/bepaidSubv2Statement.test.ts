import { describe,it,expect,vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../../supabase/functions/_shared/finalize-composable-purchase.ts',()=>({finalizeComposablePurchase:vi.fn(async()=>({ok:true}))}));
import { settleSubv2StatementReceipt } from '../../supabase/functions/_shared/bepaid-subv2-receipt';
const orderId='09d6c79f-748f-4639-94fe-b8fd60aeb81a',subId='6fd6f81d-41d7-40d0-9119-47d1d309148e',uid='2bde955b-c9d4-406c-b0ea-1ef1cdb98ec1';
function fixture(){
 const order:any={id:orderId,user_id:'user',profile_id:'profile',product_id:'product',tariff_id:'tariff',status:'pending',paid_amount:0,final_price:250,currency:'BYN'};
 const sub:any={...order,id:subId,order_id:orderId,status:'past_due'};
 const providers=[{provider:'bepaid',order_id:orderId,subscription_v2_id:subId,user_id:'user',state:'pending',meta:{tracking_id:`subv2:${subId}:order:${orderId}`} }];
 const payments:any[]=[];
 const tables:any={orders_v2:[order],subscriptions_v2:[sub],provider_subscriptions:providers,payments_v2:payments};
 const db:any={rpc:vi.fn(async()=>({data:{order_id:orderId,payment_id:'receipt'},error:null})),from:vi.fn((table:string)=>{
  const filters:any[]=[];let single=false;
  const q:any={select:()=>q,eq:(k:string,v:any)=>{filters.push((r:any)=>r[k]===v);return q;},gt:(k:string,v:any)=>{filters.push((r:any)=>r[k]>v);return q;},maybeSingle:()=>{single=true;return q;},then:(resolve:any)=>{const a=tables[table].filter((r:any)=>filters.every(f=>f(r)));return Promise.resolve({data:single?a[0]||null:a,error:null}).then(resolve);}};return q;
 })};
 const row={uid,tracking_id:`subv2:${subId}:order:${orderId}`,status:'Успешный',transaction_type:'Платеж',amount:250,currency:'BYN',paid_at:'2026-12-25T12:38:47Z'};
 return {db,row,order,sub,providers,payments};
}
describe('exact statement initial receipt',()=>{
 it('previews Khrushcheva against exact order without writes',async()=>{const h=fixture();expect(await settleSubv2StatementReceipt(h.db,h.row,true)).toMatchObject({order_id:orderId,expected_orders_created:0,expected_payments_created:1});expect(h.db.rpc).not.toHaveBeenCalled();});
 it('settles using the atomic exact-order RPC',async()=>{const h=fixture();await settleSubv2StatementReceipt(h.db,h.row,false);expect(h.db.rpc).toHaveBeenCalledWith('settle_bepaid_initial_tracking_receipt_v1',expect.objectContaining({p_order_id:orderId,p_subscription_id:subId}));});
 it.each(['foreign','amount','paid','provider','malformed'])('blocks %s without settlement or fallback',async kind=>{const h=fixture();if(kind==='foreign')h.sub.user_id='other';if(kind==='amount')h.row.amount=249;if(kind==='paid')h.order.status='paid';if(kind==='provider')h.providers[0].user_id='other';if(kind==='malformed')h.row.tracking_id='subv2:bad:order:bad';await expect(settleSubv2StatementReceipt(h.db,h.row,false)).rejects.toThrow();expect(h.db.rpc).not.toHaveBeenCalled();});
 it('same UID on same order is idempotent',async()=>{const h=fixture();h.order.status='paid';h.order.paid_amount=250;h.payments.push({id:'receipt',provider:'bepaid',provider_payment_id:uid,order_id:orderId,user_id:'user',profile_id:'profile',status:'succeeded',amount:250,currency:'BYN'});expect(await settleSubv2StatementReceipt(h.db,h.row,true)).toMatchObject({duplicate:true,expected_payments_created:0,expected_orders_created:0});});
 it('same UID on foreign order blocks',async()=>{const h=fixture();h.payments.push({provider:'bepaid',provider_payment_id:uid,order_id:'foreign'});await expect(settleSubv2StatementReceipt(h.db,h.row,false)).rejects.toThrow('uid_conflict');});
});

it('preserves actual later bank cycles for canonical recurring recovery',async()=>{const h=fixture();h.order.status='paid';h.order.paid_amount=250;h.payments.push({order_id:orderId,provider:'bepaid',provider_payment_id:'previous-bank-uid',status:'succeeded',amount:250,origin:'bepaid'});expect(await settleSubv2StatementReceipt(h.db,h.row,false)).toBeNull();expect(h.db.rpc).not.toHaveBeenCalled();});
it('manual receipt with assigned bank UID is not evidence for a new rebill',async()=>{const h=fixture();h.order.status='paid';h.payments.push({order_id:orderId,provider:'bepaid',provider_payment_id:'manual-assigned-uid',status:'succeeded',amount:250,origin:'manual_admin'});await expect(settleSubv2StatementReceipt(h.db,h.row,false)).rejects.toThrow('already_paid');expect(h.db.rpc).not.toHaveBeenCalled();});
it('duplicate on a canceled order cannot grant access',async()=>{const h=fixture();h.order.status='canceled';h.payments.push({provider:'bepaid',provider_payment_id:uid,order_id:orderId,user_id:'user',profile_id:'profile',status:'succeeded',amount:250,currency:'BYN'});await expect(settleSubv2StatementReceipt(h.db,h.row,false)).rejects.toThrow('duplicate_order_not_paid');expect(h.db.rpc).not.toHaveBeenCalled();});
it('sync passes full initial receipt identity and intercepts only creates',()=>{const source=readFileSync('supabase/functions/sync-payments-with-statement/index.ts','utf8');expect(source).toContain('uid, tracking_id: stmt.tracking_id');expect(source).toContain("change.action === 'create' && String(change.statement_data?.tracking_id");expect(source).toContain('if (receipt) { stats.applied++; continue; }');});
