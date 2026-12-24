import {it,expect,vi,beforeEach} from 'vitest';
import {isRepaymentQueueItem} from '../../supabase/functions/_shared/repayment-queue-guard';
const effects=vi.hoisted(()=>vi.fn(async()=>({success:true,ordinary:true})));
vi.mock('../../supabase/functions/_shared/bepaid-canonical-recovery.ts',async()=>{
 const actual=await vi.importActual<any>('../../supabase/functions/_shared/bepaid-canonical-recovery.ts');
 return {...actual,reconcileExactQueuePayment:effects};
});
import {reconcileExactQueuePayment} from '../../supabase/functions/payments-reconcile/historical-recovery';
const id='00000000-0000-4000-8000-000000000001';
function db(item:any,payment:any=null,provider:any=null){
 return {from:(table:string)=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:table==='payment_reconcile_queue'?item:table==='payments_v2'?payment:table==='provider_subscriptions'?provider:null,error:null})};return q;}};
}
beforeEach(()=>effects.mockClear());
it.each([
 {tracking_id:'repayment:old:order:old'},
 {tracking_id:'repayment:new:order:old:attempt:new'},
 {raw_payload:{additional_data:{repayment_link_id:'link'}}},
 {raw_payload:{transaction:{additional_data:{repayment_link_id:'link'}}}},
])('repayment is never treated as generic access fulfillment',async fields=>{
 const item={id,bepaid_uid:'receipt',status:'pending',...fields};
 expect(isRepaymentQueueItem(item)).toBe(true);
 const result=await reconcileExactQueuePayment(db(item) as never,{queueItemId:id,providerAuth:'synthetic'});
 expect(result).toMatchObject({success:true,no_writes:true,fulfillment_verified:false,repayment_route_only:true});expect(effects).not.toHaveBeenCalled();
});
it('preserves actual replacement facts even if queue tracking was stripped',async()=>{
 const result=await reconcileExactQueuePayment(db({id,bepaid_uid:'receipt',status:'pending'},{order_id:id,meta:{replacement_receipt:true}}) as never,{queueItemId:id,providerAuth:'synthetic'});
 expect(result).toMatchObject({no_writes:true,repayment_route_only:true});expect(effects).not.toHaveBeenCalled();
});
it('a provider-owned repayment without tracking also cannot grant access',async()=>{
 const item={id,bepaid_uid:'receipt',status:'pending',raw_payload:{id:'sbs_synthetic',plan:{},state:'active'}};
 const result=await reconcileExactQueuePayment(db(item,null,{meta:{repayment:{payment_link_id:id}}}) as never,{queueItemId:id,providerAuth:'synthetic'});
 expect(result).toMatchObject({no_writes:true,repayment_route_only:true});expect(effects).not.toHaveBeenCalled();
});
it('ordinary receipts retain the existing canonical recovery path',async()=>{
 expect(isRepaymentQueueItem({tracking_id:id})).toBe(false);
 expect(await reconcileExactQueuePayment(db({id,bepaid_uid:'receipt',status:'pending',tracking_id:id}) as never,{queueItemId:id,providerAuth:'synthetic'})).toEqual({success:true,ordinary:true});
 expect(effects).toHaveBeenCalledOnce();
});
