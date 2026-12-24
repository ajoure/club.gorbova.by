import {it,expect,vi} from 'vitest';
import {load} from './zg27-ingress-harness';
const {buildIdempotencyKey}=load('supabase/functions/_shared/charge-lifecycle-notifications.ts',{}).exports;
const args:any={event:'subscription_charge_failed',subscriptionV2Id:'sub',transactionUid:'uid1',failureNotificationWindow:'2026-12-24'};
it('uses native outbox daily scope across different UIDs, stable across delivery retries',()=>{
 expect(buildIdempotencyKey(args,'email')).toBe(buildIdempotencyKey({...args,transactionUid:'uid2'},'email'));
 expect(buildIdempotencyKey(args,'email')).not.toBe(buildIdempotencyKey({...args,failureNotificationWindow:'2026-12-25'},'email'));
 expect(buildIdempotencyKey({...args,failureNotificationWindow:undefined},'email')).toContain('uid1');
});
function fixture(stale=false){const notify=vi.fn(async()=>({gated:false}));const update=vi.fn(()=>q);const q:any={eq(){return q},in:async()=>({error:null})};const rpc=vi.fn(async()=>({data:{success:true,stale,notification_day:'2026-12-24'},error:null}));const db={rpc,from:()=>({update})};const h=load('supabase/functions/_shared/bepaid-failed-attempt.ts',{'./charge-lifecycle-notifications.ts':{sendChargeLifecycleNotification:notify}});const call=(tx:any={uid:'uid',status:'failed',amount:25000,currency:'BYN',created_at:'2026-12-24T06:00:00Z'})=>h.exports.handleBepaidFailedAttempt(db,{id:'sub',user_id:'buyer',order_id:'root'},'provider',tx,{});return{call,rpc,notify,update};}
it('requires complete failed operation evidence before any write',async()=>{const f=fixture();expect((await f.call({status:'failed'})).status).toBe(202);expect(f.rpc).not.toHaveBeenCalled();});
it('persists before native notification then closes queue',async()=>{const f=fixture();expect((await f.call()).status).toBe(200);expect(f.notify).toHaveBeenCalledOnce();expect(f.notify.mock.calls[0][0]).toMatchObject({transactionUid:'uid',failureNotificationWindow:'2026-12-24'});expect(f.update).toHaveBeenCalledOnce();});
it('historical failure after success records fact without notice or status regression',async()=>{const f=fixture(true);expect((await f.call()).status).toBe(200);expect(f.notify).not.toHaveBeenCalled();});
it('failed write leaves durable queue retryable and never sends',async()=>{const f=fixture();f.rpc.mockResolvedValueOnce({data:null,error:{message:'failure'}} as any);expect((await f.call()).status).toBe(202);expect(f.notify).not.toHaveBeenCalled();expect(f.update).not.toHaveBeenCalled();});
it('outbox conflict/error leaves queue retryable',async()=>{const f=fixture();f.notify.mockResolvedValueOnce({deferred:true} as any);expect((await f.call()).status).toBe(503);expect(f.update).not.toHaveBeenCalled();});
