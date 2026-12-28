import { withFixtureAdminMfaGate } from './admin-mfa-fixture';
import { it, expect, vi } from 'vitest';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const link={id:'link',meta:{repayment:{original_order_id:'order'}}};
const owned={checkout_attempt_id:'attempt',link_id:'link',order_id:'order',provider_subscription_id:'sbs_synthetic',schedule_minor:[29666,29666],interval_days:30,checkout_url:'https://checkout.bepaid.by/synthetic',provider_dispatched_at:'2026-12-20'};
const remote={id:'sbs_synthetic',state:'pending',tracking_id:'repayment:link:order:order:attempt:attempt',paid_billing_cycles:0,checkout_url:owned.checkout_url,plan:{amount:29666,currency:'BYN',infinite:false,billing_cycles:2,interval:30,interval_unit:'day'}};
function fixture(value:any=remote,ownership:any=owned){
 const exports:any={};
 const fetch=vi.fn(async()=>({ok:true,json:async()=>value}));
 class PlanError extends Error{constructor(code:string){super(code);}}
 const code=ts.transpileModule(readFileSync('supabase/functions/_shared/installment-checkout-recovery.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 runInNewContext(code,{exports,fetch,AbortSignal,require:(id:string)=>id.endsWith('/admin-mfa-gate.ts') ? { withAdminMfaGate: withFixtureAdminMfaGate } : (id.includes('credentials')?{getBepaidCredsStrict:async()=>({}),isBepaidCredsError:()=>false,createBepaidAuthHeader:()=> 'synthetic-auth'}:{RepaymentPlanError:PlanError})});
 const rpc=vi.fn(async()=>({data:{success:true,recovery:'second_admin_required'},error:null}));
 const db={rpc,from:(table:string)=>{const q:any={select:()=>q,eq:()=>q,order:()=>q,limit:()=>q,maybeSingle:async()=>({data:table==='payment_links'?link:ownership,error:null})};return q;}};
 return {helper:exports,fetch,db,rpc};
}
it('verifies exact pending SBS by GET with explicit zero cycles and fixed original plan',async()=>{
 const f=fixture();expect(await f.helper.inspectReplacementProvider(f.db,link,owned)).toMatchObject({id:owned.provider_subscription_id,zero_paid:true,amount:29666,billing_cycles:2});
 expect(f.fetch).toHaveBeenCalledOnce();expect(f.fetch.mock.calls[0][0]).toBe('https://api.bepaid.by/subscriptions/sbs_synthetic');
});
it.each([
 {...remote,id:'sbs_foreign'}, {...remote,tracking_id:'foreign'}, {...remote,paid_billing_cycles:undefined},
 {...remote,paid_billing_cycles:1}, {...remote,state:'active'}, {...remote,last_transaction:{status:'authorized'}},
 {...remote,plan:{...remote.plan,amount:29667}}, {...remote,plan:{...remote.plan,billing_cycles:3}},
 {...remote,plan:{...remote.plan,currency:'USD'}}, {...remote,checkout_url:'https://example.com/unsafe'},
])('keeps hold on absent or conflicting bank proof',async value=>{
 const f=fixture(value);await expect(f.helper.recoverInstallmentCheckout(f.db,'admin','order')).rejects.toThrow('bank_proof_required');expect(f.rpc).not.toHaveBeenCalled();
});
it('pre-dispatch recovery invokes only the guarded RPC without any provider call',async()=>{
 const f=fixture(remote,{...owned,provider_subscription_id:null,provider_dispatched_at:null,checkout_url:null});
 await f.helper.recoverInstallmentCheckout(f.db,'admin','order');expect(f.fetch).not.toHaveBeenCalled();expect(f.rpc.mock.calls[0][1]).toMatchObject({p_actor:'admin',p_mode:'not_dispatched'});
});
it('unknown no-ID remains blocked without a bank document and uses two-person RPC with one',async()=>{
 const f=fixture(remote,{...owned,provider_subscription_id:null,checkout_url:null});
 await expect(f.helper.recoverInstallmentCheckout(f.db,'admin','order')).rejects.toThrow('bank_proof_required');expect(f.rpc).not.toHaveBeenCalled();
 expect(await f.helper.recoverInstallmentCheckout(f.db,'admin','order','BANKCASE:positive-no-pending')).toMatchObject({recovery:'second_admin_required'});
 expect(f.fetch).not.toHaveBeenCalled();expect(f.rpc.mock.calls[0][1]).toMatchObject({p_mode:'bank_document',p_evidence:'BANKCASE:positive-no-pending'});
});
it('terminal proof uses the same bank identity and guarded reset instead of creating a mandate',async()=>{
 const f=fixture({...remote,state:'canceled'});await f.helper.recoverInstallmentCheckout(f.db,'admin','order');expect(f.rpc.mock.calls[0][1]).toMatchObject({p_mode:'bank_terminal',p_proof:{id:'sbs_synthetic',state:'canceled',zero_paid:true}});
 expect(f.fetch).toHaveBeenCalledOnce();
});

it('failed is terminal only after exact zero-paid bank proof',async()=>{
 const f=fixture({...remote,state:'failed',last_transaction:{status:'failed'}});
 await f.helper.recoverInstallmentCheckout(f.db,'admin','order');
 expect(f.rpc.mock.calls[0][1]).toMatchObject({p_mode:'bank_terminal',p_proof:{state:'failed',zero_paid:true}});
 expect(f.fetch).toHaveBeenCalledOnce();
});
it.each([
 {paid_billing_cycles:1}, {paid_billing_cycles:null},
 {last_transaction:{status:'successful'}}, {last_transaction:{status:'settled'}},
 {last_transaction:{status:'authorized'}}, {id:'sbs_foreign'}, {tracking_id:'foreign'},
 {state:'failed_attempt'}, {state:'processing'}, {state:'error'},
])('failed never bypasses money, identity or nonterminal-state holds',async delta=>{
 const f=fixture({...remote,state:'failed',...delta});
 await expect(f.helper.recoverInstallmentCheckout(f.db,'admin','order')).rejects.toThrow('bank_proof_required');
 expect(f.rpc).not.toHaveBeenCalled();
});
