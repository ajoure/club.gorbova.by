import { withFixtureAdminMfaGate } from '../../tests/edge/admin-mfa-fixture';
import type { Database } from '../../src/integrations/supabase/types';
import { describe, it, expect, vi } from 'vitest';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { laterAccessEnd } from '../../supabase/functions/grant-access-for-order/paid_course_addon_window';
import { zg27FixedEnd, cappedZg27Merge } from '../../supabase/functions/_shared/zg27-access-policy';
import { ZG27_PRODUCT_ID, ZG27_TIERS, ZG27_ACCESS_END_EXCLUSIVE } from '../../supabase/functions/_shared/zg27-policy';
import { courseAccessEndForPurchase } from '../../supabase/functions/_shared/course-access-window';
import { parseExactAccessTarget, exactAccessOrderAllowed, exactAccessTargetError } from '../../supabase/functions/grant-access-for-order/exact_access_target';
import { resolveStaleAccessPolicy } from '../../supabase/functions/grant-access-for-order/stale_access_policy';
import { loadGrantReplayState } from '../../supabase/functions/grant-access-for-order/replay_guard';
// Evaluate the actual Deno modules without pulling their npm: type specifier
// into the browser application's TypeScript module graph.
function loadActualModule(path:string, dependencies:Record<string,unknown> = {}) {
  const exports:Record<string,any> = {};
  const compiled=ts.transpileModule(readFileSync(path,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  runInNewContext(compiled,{exports,Date,require:(name:string)=>{
 if(name.endsWith('/admin-mfa-gate.ts')) return { withAdminMfaGate: withFixtureAdminMfaGate };

    if(!(name in dependencies))throw new Error(`unexpected module ${name}`);
    return dependencies[name];
  }});
  return exports;
}
const calendar=loadActualModule('supabase/functions/_shared/resolve-access-window.ts');
const {resolveGrantPaymentWindow,accessDateReachesWindow}=loadActualModule('supabase/functions/grant-access-for-order/payment_window.ts',{'../_shared/resolve-access-window.ts':calendar});
const source = readFileSync('supabase/functions/grant-access-for-order/index.ts','utf8');
const code = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const O='aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', A='bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const END='2027-01-15T00:00:00.000Z';
const CANCELED: Database['public']['Enums']['subscription_status'] = 'canceled';
function fixture(options: any = {}) {
  const order={id:O,user_id:'u',profile_id:'p',product_id:'prod',tariff_id:'tar',status:'paid',paid_amount:100,meta:{},
    product:{id:'prod',code:'course',entitlement_mode:options.mode ?? 'order_based_only',meta:{}},tariff:{id:'tar',access_days:30,meta:{}}};
  Object.assign(order.meta, options.orderMeta || {});
  if(options.zg) {order.product_id=ZG27_PRODUCT_ID;order.product.id=ZG27_PRODUCT_ID;order.tariff_id=ZG27_TIERS.first.tariffId;order.tariff.meta={course_access:{kind:'fixed_exclusive_end',timezone:'Europe/Minsk',end_exclusive:ZG27_ACCESS_END_EXCLUSIVE}};}
  const ent={id:'ent',user_id:'u',order_id:O,product_id:order.product_id,product_code:'course',status:'active',expires_at:END,meta:{},...options.ent};
  const sub={id:'sub',user_id:'u',order_id:O,product_id:order.product_id,tariff_id:order.tariff_id,status:'active',access_end_at:END,meta:{},...options.sub};
  const rows:any={orders_v2:[order,...(options.other ? [{id:A,user_id:'u',product_id:'prod'}]:[])],
    entitlements:options.missingEnt?[]:[ent],subscriptions_v2:[...(options.withSub?[sub]:[]),...(options.oldCancelled?[{...sub,id:'old-sub',order_id:A,status:CANCELED,meta:{extended_by_orders:[O]}}]:[])],
    provider_subscriptions:options.providers || [],
    payments_v2:[{id:'pay',order_id:O,status:'succeeded',paid_at:'2026-12-16T00:00:00.000Z'}]};
  if(options.orderSubs) rows.subscriptions_v2=options.orderSubs;
  const mutations:any[]=[]; const reads:any[]=[];
  const db={from(table:string){let filters:any[]=[];let columns='';let kind='read';let value:any;let single=false;
    const q:any=new Proxy({}, {get(_t,k){
      if(k==='then')return (resolve:any,reject:any)=>Promise.resolve().then(()=>{
        const matched=(rows[table]||[]).filter((r:any)=>filters.every(([key,v])=>r[key]===v));
        if(kind!=='read') {mutations.push({table,kind,value}); if(['entitlements','subscriptions_v2'].includes(table)) {
          if (!options.completePrimary) throw new Error('PRIMARY_WRITE_BOUNDARY');
          if(kind==='insert') { const added={id:'created-ent',...value};(rows[table]??=[]).push(added);return {data:single?added:[added],error:null}; }
          for(const row of matched)Object.assign(row,value);
          return {data:single?(matched[0]??null):matched,error:null};
        } return {data:null,error:null};}
        reads.push({table,columns,filters});
        const label=table==='entitlements'&&filters.some(([k,v])=>k==='product_id'&&v===null)?'legacy_entitlement':table==='entitlements'?(filters.some(([k])=>k==='order_id')?'entitlement':'product_entitlement'):table==='subscriptions_v2'?(filters.some(([k])=>k==='order_id')?'subscription':'product_subscriptions'):table==='orders_v2'&&filters.some(([k,v])=>k==='id'&&v===A)?'manual_order':table;
        if(options.fail===label&&columns.includes('status')||options.fail==='manual_order'&&label==='manual_order'
          ||options.fail==='writer_entitlement'&&table==='entitlements'&&columns==='id, expires_at, product_code, product_id, meta'
          ||options.fail==='collision'&&table==='entitlements'&&columns==='id, product_code, product_id, user_id'
          ||options.fail==='candidate'&&table==='subscriptions_v2'&&columns.includes('auto_renew'))return {data:null,error:{message:'unavailable'}};
        return {data:single?(matched[0]??null):matched,error:null};
      }).then(resolve,reject);
      if(k==='select')return (s:string)=>{columns=s;return q};
      if(k==='is')return (key:string,v:any)=>{filters.push([key,v]);return q};
      if(k==='eq')return (key:string,v:any)=>{filters.push([key,v]);return q};
      if(k==='maybeSingle'||k==='single')return ()=>{single=true;return q};
      if(['insert','update','upsert','delete'].includes(String(k)))return (v:any)=>{kind=String(k);value=v;return q};
      return ()=>q;
    }});return q;},rpc:vi.fn(async(name:string,args:any)=>{
      if(name==='create_or_reuse_order_subscription' && options.rpcResult){
        if(options.rpcResult==='error')return {data:null,error:{code:'P0001'}};
        const candidate={id:'rpc-sub',...args._candidate};rows.subscriptions_v2.push(candidate);
        if(options.rpcNoEnt)rows.entitlements=[];
        return {data:{id:candidate.id,reused:options.rpcResult==='reused'},error:null};
      }
      return {data:null,error:null};
    })};
  const secondary=vi.fn(async()=>[{outcome:'existing'}]);const notify=vi.fn(async()=>new Response('{}',{status:200}));
  const registry:any={createClient:()=>db,loadGrantReplayState,resolveGrantPaymentWindow,accessDateReachesWindow,laterAccessEnd,
    resolveGrantAccessCaller:async()=>({ok:true,caller:{type:'service_role',actorType:'system',actorUserId:null,actorLabel:'service_role'}}),
    detectBranch:()=> 'standard',enforceBranchPolicy:()=>null,parseExactAccessTarget,exactAccessTargetError,exactAccessOrderAllowed,
    paymentReallocationReplay:async()=> 'none',hasHistoricalReceiptMarker:()=>false,
    zg27FixedEnd,courseAccessEndForPurchase,shouldAlignPaidAddonWindow:()=>false,
    evaluateGrantEligibility:()=>({reason:'would_allow',evidence:{}}),resolveProductAccessRules:async()=>[{}],
    syncSecondaryProductAccessForUser:secondary,syncConfiguredClubBonusCascade:async()=>({status:'existing',product_access:[]}),
    resolveProviderLinkedSubscription:async()=>({outcome:'no_provider_linked'}),resolveStaleAccessPolicy,
    cappedZg27Merge};
  let handler:any;
  runInNewContext(code,{exports:{},require:(__mfaImport: string)=>__mfaImport.endsWith('/admin-mfa-gate.ts') ? { withAdminMfaGate: withFixtureAdminMfaGate } : (new Proxy(registry,{get:(t,k)=>t[k]??(()=>null)})),
    Deno:{serve:(fn:any)=>handler=fn,env:{get:(k:string)=>k==='SUPABASE_URL'?'https://example.invalid':'test-only'}},
    Request,Response,Date,JSON,crypto:globalThis.crypto,console:{log(){},warn(){},error(){}},
    fetch:notify,AbortController,setTimeout,clearTimeout});
  return {run:async(body={})=>{const r=await handler(new Request('https://example.invalid',{method:'POST',body:JSON.stringify({orderId:O,...body})}));return {status:r.status,body:await r.json()};},db,mutations,secondary,notify,reads,rows};
}
const primary=(f:ReturnType<typeof fixture>)=>f.mutations.filter(x=>['entitlements','subscriptions_v2'].includes(x.table));
describe('actual grant handler sequential replay guard',()=>{
  it('order-only replay has no subscription requirement and repairs existing downstream stages',async()=>{const f=fixture();const r=await f.run();expect(r.status).toBe(200);expect(r.body.already_fulfilled).toBe(true);expect(r.body.subscription_id).toBeNull();expect(primary(f)).toEqual([]);expect(f.secondary).toHaveBeenCalledOnce();expect(f.notify).toHaveBeenCalledOnce();});
  it('commits first no-sub primary then skips every repeated callback',async()=>{
    const f=fixture({missingEnt:true,completePrimary:true});
    const first=await f.run({grantTelegram:false,grantGetcourse:false});
    expect(first.body.success,JSON.stringify(first.body)).toBe(true);
    expect(primary(f)).toHaveLength(1);
    const frozen=JSON.stringify(f.rows.entitlements);
    for(let i=0;i<7;i++)expect((await f.run()).body.already_fulfilled).toBe(true);
    expect(primary(f)).toHaveLength(1);expect(JSON.stringify(f.rows.entitlements)).toBe(frozen);
  });
  it('manual-preserved failure satisfies the actual scheduled caller failure condition',async()=>{
    const f=fixture({ent:{status:'revoked'}});const r=await f.run();
    const caller=readFileSync('supabase/functions/activate-scheduled-product-access/index.ts','utf8');
    const expression=caller.match(/const failed = ([\s\S]*?);/)![1];
    const failed=runInNewContext(expression,{grantError:null,grantData:r.body,noUser:false});
    expect(failed).toBe(true);expect(primary(f)).toEqual([]);
  });
  it('fixed ZG27 no-sub replay is complete without a subscription',async()=>{
    const f=fixture({zg:true,ent:{expires_at:ZG27_ACCESS_END_EXCLUSIVE}});
    expect((await f.run()).body.already_fulfilled).toBe(true);expect(primary(f)).toEqual([]);
  });
  it('fixed ZG27 stale entitlement still reaches primary repair',async()=>{
    const f=fixture({zg:true});expect((await f.run()).body.already_fulfilled).not.toBe(true);expect(primary(f)).toHaveLength(1);
  });
  it('explicit exact target cannot be silently ignored for an order-only product',async()=>{
    const f=fixture();const r=await f.run({expectedExistingSubscriptionId:A,customAccessEndAt:END,extendFromCurrent:true});
    expect(r.status).toBe(409);expect(r.body.error).toBe('exact_access_order_not_eligible');expect(primary(f)).toEqual([]);
  });
  for(const end of [END,'2026-12-17T00:00:00Z'])it(`preserves the current canceled subscription with end ${end}`,async()=>{
    const f=fixture({mode:'subscription',withSub:true,sub:{status:CANCELED,access_end_at:end}});
    const before=JSON.stringify(f.rows);const r=await f.run();
    expect(r.status).toBe(409);expect(r.body.success).toBe(false);expect(r.body.error).toBe('manual_access_preserved');
    expect(r.body.existing.status).toBe(CANCELED);expect(JSON.stringify(f.rows)).toBe(before);
    expect(primary(f)).toEqual([]);expect(f.secondary).not.toHaveBeenCalled();expect(f.notify).not.toHaveBeenCalled();
  });
  it('does not confuse a superseded canceled chain with the current active subscription',async()=>{
    const f=fixture({mode:'subscription',withSub:true,oldCancelled:true});
    const r=await f.run();expect(r.status).toBe(200);expect(r.body.already_fulfilled).toBe(true);expect(r.body.subscription_id).toBe('sub');expect(primary(f)).toEqual([]);
  });
  it('subscription product still recognises fulfilled primary',async()=>{const f=fixture({mode:'subscription',withSub:true});expect((await f.run()).body.already_fulfilled).toBe(true);expect(primary(f)).toEqual([]);});
  for(const name of ['entitlement','subscription','product_entitlement','product_subscriptions','legacy_entitlement'])it(`fails closed on ${name} read error`,async()=>{const f=fixture({fail:name,...(name==='legacy_entitlement'?{missingEnt:true}:{})});const r=await f.run();expect(r.status).toBe(500);expect(r.body.error).toContain('lookup_failed');expect(primary(f)).toEqual([]);expect(f.secondary).not.toHaveBeenCalled();});
  for(const fail of ['writer_entitlement','collision','candidate'])it(`fails closed at late primary lookup ${fail}`,async()=>{
    const f=fixture({missingEnt:true,fail});const r=await f.run();expect(r.status).toBeGreaterThanOrEqual(400);expect(primary(f)).toEqual([]);
  });
  for(const marker of [O,`  ${O.toUpperCase()}  `,null,'','malformed'])it(`preserves shortened/expired same purchase marker ${marker}`,async()=>{const f=fixture({ent:{order_id:A,status:'expired',expires_at:'2026-12-17T00:00:00Z',meta:{manual_access_edit_last_at:'2026-12-18T00:00:00Z',manual_access_edit_last_order_id:marker}}});const before=JSON.stringify(f.rows);const r=await f.run();expect(r.status).toBe(409);expect(r.body.success).toBe(false);expect(r.body.error).toBe('manual_access_preserved');expect(JSON.stringify(f.rows)).toBe(before);expect(primary(f)).toEqual([]);expect(f.secondary).not.toHaveBeenCalled();expect(f.notify).not.toHaveBeenCalled();});
  it('preserves explicit revocation without falsely reporting activated',async()=>{const f=fixture({ent:{status:'revoked'}});const r=await f.run();expect(r.status).toBe(409);expect(r.body.existing.status).toBe('revoked');expect(r.body.success).toBe(false);expect(primary(f)).toEqual([]);});
  it('preserves a manually shortened legacy code-only entitlement',async()=>{
    const f=fixture({ent:{product_id:null,status:'expired',expires_at:'2026-12-17T00:00:00Z',meta:{manual_access_edit_last_at:'2026-12-18',manual_access_edit_last_order_id:O}}});
    const r=await f.run();expect(r.status).toBe(409);expect(primary(f)).toEqual([]);
  });
  for(const meta of [{manual_access_edit_last_order_id:O},
    {manual_access_edit_last_at:'',manual_access_edit_last_order_id:O},
    {manual_access_edit_last_at:null,manual_access_edit_last_order_id:null}])it(`preserves incomplete manual hint ${JSON.stringify(meta)}`,async()=>{
      const f=fixture({ent:{order_id:A,status:'expired',expires_at:'2026-12-17T00:00:00Z',meta}});
      const r=await f.run();expect(r.status).toBe(409);expect(r.body.success).toBe(false);expect(primary(f)).toEqual([]);
    });
  it('normalizes a proven old-order UUID without blocking a legitimate new purchase',async()=>{
    const f=fixture({other:true,ent:{order_id:A,meta:{manual_access_edit_last_at:'2026-12-18',manual_access_edit_last_order_id:` ${A.toUpperCase()} `}}});
    const r=await f.run();expect(r.status).not.toBe(409);expect(primary(f)).toHaveLength(1);
  });
  it('cannot prove an unrelated manual marker if order lookup fails',async()=>{const f=fixture({fail:'manual_order',ent:{order_id:A,meta:{manual_access_edit_last_at:'2026-12-18',manual_access_edit_last_order_id:A}}});expect((await f.run()).status).toBe(500);expect(primary(f)).toEqual([]);});
  for(const options of [{missingEnt:true},{ent:{expires_at:'2026-12-17T00:00:00Z'}},{mode:'subscription'},{other:true,ent:{order_id:A,meta:{manual_access_edit_last_at:'2026-12-18',manual_access_edit_last_order_id:A}}}])it(`retains actual writer boundary for missing/stale/legal new purchase ${JSON.stringify(options)}`,async()=>{const f=fixture(options);const r=await f.run();expect(r.body.already_fulfilled).not.toBe(true);expect(primary(f),JSON.stringify(r.body)).toHaveLength(1);});
});


describe('canonical replay chain selection', () => {
  const current={id:'current',user_id:'u',order_id:O,product_id:'prod',tariff_id:'tar',status:'past_due',access_end_at:null,meta:{}};
  const old={...current,id:'old',status:'canceled'};
  const providers=[{provider:'bepaid',order_id:O,subscription_v2_id:'current',state:'active'}, {provider:'bepaid',order_id:O,subscription_v2_id:'old',state:'pending'}];
  it('selects current provider-linked past_due alongside old canceled history',async()=>{
    const f=fixture({orderSubs:[old,current],providers});
    const state=await loadGrantReplayState(f.db,{id:O,user_id:'u',product_id:'prod',tariff_id:'tar'});
    expect(state.subscription?.id).toBe('current');
    expect(state.preserved).toBeNull();
  });
  it.each(['revoked','suspended'])('preserves current manual/terminal %s',async(status)=>{
    const f=fixture({orderSubs:[old,{...current,status}],providers});
    const state=await loadGrantReplayState(f.db,{id:O,user_id:'u',product_id:'prod',tariff_id:'tar'});
    expect(state.preserved?.id).toBe('current');
  });
  it('preserves a manually shortened current window',async()=>{
    const f=fixture({orderSubs:[old,{...current,meta:{manual_access_edit_last_order_id:O}}],providers});
    const state=await loadGrantReplayState(f.db,{id:O,user_id:'u',product_id:'prod',tariff_id:'tar'});
    expect(state.preserved?.id).toBe('current');
  });
  it.each([[[]],[[...providers,{...providers[0],subscription_v2_id:'unknown'}]]])('fails closed without one canonical link',async(links)=>{
    const f=fixture({orderSubs:[old,current],providers:links});
    await expect(loadGrantReplayState(f.db,{id:O,user_id:'u',product_id:'prod'})).rejects.toThrow('access_replay_subscription_ambiguous');
  });
  it('fails closed with another non-canceled chain',async()=>{
    const f=fixture({orderSubs:[{...old,status:'active'},current],providers});
    await expect(loadGrantReplayState(f.db,{id:O,user_id:'u',product_id:'prod'})).rejects.toThrow('access_replay_subscription_ambiguous');
  });
});


describe('one-time duplicate handler no-write replay',()=>{
  const twin={id:'a',user_id:'u',order_id:O,product_id:'prod',tariff_id:'tar',status:'active',access_start_at:'2026-12-16T00:00:00Z',access_end_at:END,created_at:'2026-12-16T00:00:00Z',meta:{granted_by:'grant-access-for-order',initial_order_id:O}};
  for(const status of ['active','canceled'])it(`already granted with ${status} twin`,async()=>{
    const f=fixture({mode:'subscription',orderMeta:{payment_flow:'admin_one_time'},orderSubs:[twin,{...twin,id:'b',status,created_at:'2026-12-16T00:00:00.177Z'}]});
    const r=await f.run();expect(r.status).toBe(200);expect(r.body.already_fulfilled).toBe(true);
    expect(f.mutations).toEqual([]);expect(f.notify).not.toHaveBeenCalled();expect(f.secondary).not.toHaveBeenCalled();
  });
  for(const option of [{missingEnt:true},{ent:{status:'revoked'}},{ent:{expires_at:'2026-12-17'}}])it(`does not repair duplicate access ${JSON.stringify(option)}`,async()=>{
    const f=fixture({...option,mode:'subscription',orderMeta:{payment_flow:'admin_one_time'},orderSubs:[twin,{...twin,id:'b'}]});
    expect((await f.run()).status).not.toBe(200);expect(primary(f)).toEqual([]);
  });
});


describe('actual grant handler create/reuse RPC',()=>{
 for(const outcome of ['created','reused'])it(`handles ${outcome} subscription`,async()=>{
   const f=fixture({mode:'subscription',completePrimary:true,rpcResult:outcome});
   const r=await f.run({grantTelegram:false,grantGetcourse:false});
   expect(r.status,JSON.stringify(r.body)).toBe(200);expect(r.body.success).toBe(true);
   expect(f.db.rpc).toHaveBeenCalledWith('create_or_reuse_order_subscription',expect.objectContaining({_candidate:expect.objectContaining({order_id:O,user_id:'u',product_id:'prod',tariff_id:'tar'})}));
   expect(f.mutations.filter(x=>x.table==='subscriptions_v2')).toEqual([]);
   if(outcome==='reused'){expect(r.body.already_fulfilled).toBe(true);expect(f.notify).not.toHaveBeenCalled();}
 });
 it('RPC failure cannot fall back to direct INSERT',async()=>{const f=fixture({mode:'subscription',completePrimary:true,rpcResult:'error'});const r=await f.run();expect(r.status).toBe(500);expect(r.body.error).toBe('subscription_create_failed');expect(f.mutations.filter(x=>x.table==='subscriptions_v2')).toEqual([]);});
 it('losing call refuses success without a completed entitlement',async()=>{const f=fixture({mode:'subscription',completePrimary:true,rpcResult:'reused',rpcNoEnt:true});const r=await f.run();expect(r.status,JSON.stringify(r.body)).toBe(500);expect(r.body.error).toBe('concurrent_access_not_complete');expect(f.notify).not.toHaveBeenCalled();});
});
