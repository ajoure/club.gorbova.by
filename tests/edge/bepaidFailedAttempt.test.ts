import {it,expect,vi} from 'vitest';
import {load,loadText} from './zg27-ingress-harness';
import {readFileSync} from 'node:fs';
const {buildIdempotencyKey}=load('supabase/functions/_shared/charge-lifecycle-notifications.ts',{}).exports;
const args:any={event:'subscription_charge_failed',subscriptionV2Id:'sub',transactionUid:'uid1',failureNotificationWindow:'2026-12-24'};
it('uses native outbox daily scope across different UIDs, stable across delivery retries',()=>{
 expect(buildIdempotencyKey(args,'email')).toBe(buildIdempotencyKey({...args,transactionUid:'uid2'},'email'));
 expect(buildIdempotencyKey(args,'email')).not.toBe(buildIdempotencyKey({...args,failureNotificationWindow:'2026-12-25'},'email'));
 expect(buildIdempotencyKey({...args,failureNotificationWindow:undefined},'email')).toContain('uid1');
});
function fixture(stale=false,meta:any={}){const notify=vi.fn(async()=>({gated:false}));const update=vi.fn(()=>q);const q:any={eq(){return q},in:async()=>({error:null})};const rpc=vi.fn(async()=>({data:{success:true,stale,finite:meta.installment?.model==='bepaid_finite_subscription',notification_day:'2026-12-24'},error:null}));const db={rpc,from:()=>({update})};const h=load('supabase/functions/_shared/bepaid-failed-attempt.ts',{'./charge-lifecycle-notifications.ts':{sendChargeLifecycleNotification:notify}});const call=(tx:any={uid:'uid',status:'failed',amount:25000,currency:'BYN',created_at:'2026-12-24T06:00:00Z'})=>h.exports.handleBepaidFailedAttempt(db,{id:'sub',user_id:'buyer',order_id:'root',meta},'provider',tx,{});return{call,rpc,notify,update};}
it('requires complete failed operation evidence before any write',async()=>{const f=fixture();expect((await f.call({status:'failed'})).status).toBe(202);expect(f.rpc).not.toHaveBeenCalled();});
it('persists before native notification then closes queue',async()=>{const f=fixture();expect((await f.call()).status).toBe(200);expect(f.notify).toHaveBeenCalledOnce();expect(f.notify.mock.calls[0][0]).toMatchObject({transactionUid:'uid',failureNotificationWindow:'2026-12-24'});expect(f.update).toHaveBeenCalledOnce();});
it('historical failure after success records fact without notice or status regression',async()=>{const f=fixture(true);expect((await f.call()).status).toBe(200);expect(f.notify).not.toHaveBeenCalled();});
it('failed write leaves durable queue retryable and never sends',async()=>{const f=fixture();f.rpc.mockResolvedValueOnce({data:null,error:{message:'failure'}} as any);expect((await f.call()).status).toBe(503);expect(f.notify).not.toHaveBeenCalled();expect(f.update).not.toHaveBeenCalled();});
it('outbox conflict/error leaves queue retryable',async()=>{const f=fixture();f.notify.mockResolvedValueOnce({deferred:true} as any);expect((await f.call()).status).toBe(503);expect(f.update).not.toHaveBeenCalled();});

it('recovers only after canonical grant proof and never over final finite status',()=>{const {failedAttemptRecoveryPatch}=load('supabase/functions/_shared/bepaid-failed-attempt.ts',{}).exports;const sub={status:'past_due',meta:{last_failed_transaction_uid:'uid'}};expect(failedAttemptRecoveryPatch(sub,'ok',false)).toEqual({status:'active'});expect(failedAttemptRecoveryPatch(sub,'error',false)).toEqual({});expect(failedAttemptRecoveryPatch(sub,'ok',true)).toEqual({});});

it('permanent delivery review closes ledger queue with a visible error instead of sending forever',async()=>{const f=fixture();f.notify.mockResolvedValueOnce({delivery_requires_review:true} as any);expect((await f.call()).status).toBe(200);expect(f.update.mock.calls[0][0]).toMatchObject({status:'materialized',last_error:'notification_delivery_requires_review'});});

it('a reclaimed native day-slot is held for review and never dispatches again',async()=>{const h=loadText(readFileSync('supabase/functions/_shared/charge-lifecycle-notifications.ts','utf8')+'\nexport {claimSlot};',{});const update=vi.fn(()=>({eq:async()=>({error:null})}));const db={rpc:async()=>({data:[{claimed:true,attempt_count:2}],error:null}),from:()=>({update})};expect(await h.exports.claimSlot(db,'buyer','email','subscription_charge_failed','key',{failure_notification_window:'today'})).toEqual({claimed:false,reason:'delivery_requires_review'});expect(update).toHaveBeenCalledOnce();expect(h.effects).not.toHaveBeenCalled();});

it('recovery CAS is tied to the exact failed UID observed before canonical grant',()=>{const {guardFailedAttemptRecovery}=load('supabase/functions/_shared/bepaid-failed-attempt.ts',{}).exports;const q={eq:vi.fn(()=> 'guarded')};expect(guardFailedAttemptRecovery(q,{meta:{last_failed_transaction_uid:'old'}},{status:'active'})).toBe('guarded');expect(q.eq).toHaveBeenCalledWith('meta->>last_failed_transaction_uid','old');});

it('finite installment uses the existing installment lifecycle event',async()=>{const f=fixture(false,{installment:{model:'bepaid_finite_subscription'}});await f.call();expect(f.notify.mock.calls[0][0]).toMatchObject({event:'installment_charge_failed'});});

it('accepts native failed_attempt with missing amount as an explicitly unknown zero fact',async()=>{const f=fixture();expect((await f.call({uid:'uid',status:'failed',amount:null,currency:'BYN',created_at:'2026-12-24T06:00:00Z'})).status).toBe(200);expect(f.rpc.mock.calls[0][1]).toMatchObject({p_amount:0,p_amount_known:false});expect(f.notify.mock.calls[0][0]).toMatchObject({amount:0});});
