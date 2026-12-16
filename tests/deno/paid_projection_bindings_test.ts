import { createPaidProjectionHandlers, validProjectionPayload } from '../../supabase/functions/grant-access-for-order/paid_projection_bindings.ts';
import { dispatchPaidFulfillment } from '../../supabase/functions/_shared/paid-fulfillment-projections.ts';
import { createPaidFulfillmentWorker } from '../../supabase/functions/paid-fulfillment-worker/handler.ts';
const id='11111111-1111-4111-8111-111111111111';
const p=(kind:string)=>({source:'paid_primary_commit',kind,order_id:id,receipt_id:id,product_id:id,user_id:id,profile_id:null,tariff_id:null,offer_id:id,product_code:'synthetic',payment_start_at:'2026-01-01T00:00:00Z',subscription_id:null,access_start_at:'2026-01-01T00:00:00Z',access_end_at:'2026-02-01T00:00:00Z',notify_customer:false});
function eq(a:unknown,b:unknown){if(JSON.stringify(a)!==JSON.stringify(b))throw new Error(JSON.stringify({a,b}));}
function dbMock(opts:{paid?:boolean;status?:string;rules?:any[]}={}){
 const mutations:string[]=[];
 return {mutations,rpc(){return Promise.resolve({data:true,error:null})},from(table:string){let query:any={select(){return query},eq(){return query},is(){return query},order(){return Promise.resolve({data:opts.rules||[],error:null})},maybeSingle(){return Promise.resolve({data:table==='orders_v2'?{id,user_id:id,product_id:id,status:opts.status || (opts.paid===false?'pending':'paid'),offer_id:id,tariff_id:null}: {id,code:'synthetic',name:'Synthetic'},error:null})},update(){mutations.push(table);return query}};return query;}};
}
Deno.test('bindings deny unknown source/kind before any IO',async()=>{
 let io=0;const h=createPaidProjectionHandlers({from(){io++;throw Error()}},{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:()=>{throw Error()}});
 for(const source of ['request','admin',null])eq(await h.notification({...p('notification'),source},id),'rejected');
 eq(validProjectionPayload(p('telegram'),'getcourse'),false);eq(validProjectionPayload({...p('telegram'),role:'service_role'},'telegram'),false);eq(io,0);
});
Deno.test('fixed downstream bodies and no primary mutations',async()=>{
 const db=dbMock(); const calls:any[]=[];
 const h=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async(url,init)=>{calls.push([String(url),JSON.parse(String(init?.body))]);return Response.json(String(url).endsWith('/getcourse-grant-access')?{ok:true,status:'success'}:{success:true})}});
 eq(await h.notification(p('notification'),id),'completed');eq(await h.documents(p('documents'),id),'completed');eq(await h.getcourse(p('getcourse'),id),'completed');
 eq(calls.map(c=>c[0]),['notify-order-purchased','canonical-document-payment-hook','getcourse-grant-access'].map(n=>'https://synthetic.invalid/functions/v1/'+n));
 eq(calls[0][1],{order_id:id});eq(db.mutations,[]);
});
Deno.test('unpaid identity rejected without provider call',async()=>{
 const h=createPaidProjectionHandlers(dbMock({paid:false}),{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:()=>{throw Error('must not fetch')}});
 eq(await h.notification(p('notification'),id),'rejected');
});
Deno.test('provider non2xx and semantic errors quarantined',async()=>{
 for(const response of [new Response('',{status:503}),Response.json(null),Response.json([]),Response.json({}),Response.json('accepted'),Response.json({success:false}),Response.json({status:'failed'}),Response.json({success:true,telegram_admin:{results:[{error:'synthetic failure'}]}})]){
  const h=createPaidProjectionHandlers(dbMock(),{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async()=>response});
  eq(await h.notification(p('notification'),id),'unknown');
 }
});
Deno.test('telegram finite rule uses durable window and suppresses customer notification',async()=>{
 const calls:any[]=[]; const db=dbMock({rules:[{id,target_ref:id,conditions:null,duration_days:3}]});
 const h=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async(_url,init)=>{calls.push(JSON.parse(String(init?.body)));return Response.json({success:true})}});
 eq(await h.telegram({...p('telegram'),access_start_at:'2026-01-20T00:00:00Z'},id),'completed');eq(calls[0].valid_until,'2026-01-04T00:00:00.000Z');eq(calls[0].notify_customer,false);eq(db.mutations,[]);
});
Deno.test('dispatcher claims only pending; processing unknown never replay',async()=>{
 const rows=[{id,stage:'notification',state:'pending'},{id:'other',stage:'documents',state:'unknown'},{id:'processing',stage:'telegram',state:'processing'}];
 let claims=0, calls=0;
 const db:any={from(){return{select(){return this},eq(){return this},order(){return Promise.resolve({data:rows,error:null})}}},rpc(name:string,args:any){if(name==='paid_fulfillment_intent_is_eligible')return Promise.resolve({data:true,error:null});if(name==='claim_paid_fulfillment_intent'){claims++;return Promise.resolve({data:{claimed:true,id:args.p_intent_id,stage:'notification',payload:p('notification'),claim_token:args.p_token},error:null})}return Promise.resolve({data:true,error:null})}};
 const handler=async()=>{calls++;return 'completed' as const};
 const result=await dispatchPaidFulfillment(db,id,{notification:handler,telegram:handler,getcourse:handler,secondary:handler,documents:handler});
 eq(claims,1);eq(calls,1);eq(result.results.documents,'unknown');eq(result.results.telegram,'processing');eq(result.projection_status,'pending_review');
});
Deno.test('worker exact auth before DB for spoofed claims, missing secret and methods',async()=>{
 let dbCalls=0; const worker=createPaidFulfillmentWorker({serviceKey:'synthetic-secret',db(){dbCalls++;throw Error()}});
 for(const headers of ([{},{Authorization:'Bearer eyJrole_service_role'},{apikey:'wrong'}] as Record<string,string>[]))eq((await worker(new Request('https://synthetic.invalid',{method:'POST',headers}))).status,401);
 eq((await worker(new Request('https://synthetic.invalid',{headers:{apikey:'synthetic-secret'}}))).status,405);eq(dbCalls,0);
 const empty=createPaidFulfillmentWorker({serviceKey:'',db(){throw Error()}});eq((await empty(new Request('https://synthetic.invalid',{method:'POST'}))).status,401);
});
Deno.test('worker recovers orphan pending without webhook, bounded query, unique operation',async()=>{
 let calls=0; const reads:any[]=[];
 const worker=createPaidFulfillmentWorker({serviceKey:'synthetic',db:()=>({rpc(name:string,args:any){reads.push([name,args]);return Promise.resolve({data:[{fulfillment_id:id},{fulfillment_id:id}],error:null})}}),dispatch:async()=>{calls++;return {results:{notification:'completed'},projection_status:'completed'}}});
 const response=await worker(new Request('https://synthetic.invalid',{method:'POST',headers:{apikey:'synthetic'}}));eq(response.status,200);eq(calls,1);eq(reads,[['list_due_paid_fulfillment_operations',{p_include_getcourse:false}]]);
});
Deno.test('secondary no-rule path converts prereg and preorder without primary mutation',async()=>{
 const writes:string[]=[]; const rpcs:any[]=[];
 const db:any={from(table:string){let q:any={select(){return q},eq(){return q},is(){return q},in(){return Promise.resolve({error:null})},order(){return q},then(resolve:any){return Promise.resolve({data:[],error:null}).then(resolve)},update(){writes.push(table);return q},maybeSingle(){return Promise.resolve({data:table==='orders_v2'?{id,user_id:id,product_id:id,status:'paid',tariff_id:null,offer_id:id}:{id,code:'synthetic'},error:null})}};return q},rpc(name:string,args:any){if(name==='paid_fulfillment_intent_is_eligible')return Promise.resolve({data:true,error:null});rpcs.push([name,args]);return Promise.resolve({data:{ok:true},error:null})}};
 const h=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:()=>{throw Error('unexpected network')}});
 eq(await h.secondary(p('secondary'),id),'completed');eq(writes,['course_preregistrations']);eq(rpcs,[['convert_preorder_on_pay_atomic',{p_paid_order_id:id}]]);
});
Deno.test('secondary product rule DB read failure is quarantined by executor before prereg/preorder',async()=>{
 let target=''; let finish:any=null; const writes:string[]=[];
 const db:any={from(table:string){let q:any={select(){return q},eq(k:string,v:string){if(k==='grant_target_type')target=v;return q},is(){return q},order(){return q},then(resolve:any){return Promise.resolve({data:null,error:table==='access_rules'&&target==='product_access'?{message:'synthetic outage'}:null}).then(resolve)},update(){writes.push(table);return q},maybeSingle(){return Promise.resolve({data:table==='orders_v2'?{id,user_id:id,product_id:id,status:'paid',tariff_id:null,offer_id:id}:{id,code:'synthetic'},error:null})}};return q},rpc(name:string,args:any){if(name==='paid_fulfillment_intent_is_eligible')return Promise.resolve({data:true,error:null});if(name==='claim_paid_fulfillment_intent')return Promise.resolve({data:{claimed:true,id,stage:'secondary',payload:p('secondary'),claim_token:args.p_token},error:null});if(name==='finish_paid_fulfillment_intent'){finish=args;return Promise.resolve({data:true,error:null})}throw Error('must not convert preorder')}};
 const h=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:()=>{throw Error('no network')}});
 const {executePaidProjection}=await import('../../supabase/functions/grant-access-for-order/paid_projection.ts');
 eq(await executePaidProjection(db,id,h),'unknown');eq(finish.p_outcome,'unknown');eq(writes,[]);
});
Deno.test('rule resolver opt-in rejects tariff and product DB errors, legacy default preserved',async()=>{
 const {resolveProductAccessRules}=await import('../../supabase/functions/_shared/product-access-grants.ts');
 const db:any={from(){const q:any={select(){return q},eq(){return q},is(){return q},order(){return Promise.resolve({data:null,error:{message:'synthetic'}})}};return q}};
 for(const tariff of [null,id]){
  let threw=false;try{await resolveProductAccessRules(db,id,tariff,{throwOnReadError:true})}catch{threw=true}eq(threw,true);
 }
 eq(await resolveProductAccessRules(db,id,null),[]);
});
Deno.test('club bonus cascade propagates opt-in product-rule read failure',async()=>{
 const {syncConfiguredClubBonusCascade}=await import('../../supabase/functions/_shared/club-bonus-entitlement-source.ts');
 let target=''; const db:any={from(){const q:any={select(){return q},eq(k:string,v:string){if(k==='grant_target_type')target=v;return q},is(){return q},order(){return q},then(resolve:any){return Promise.resolve(target==='club'?{data:[{id,duration_days:3,conditions:{grant_tariff_id:id}}],error:null}:{data:null,error:{message:'synthetic cascade outage'}}).then(resolve)}};return q},rpc(){return Promise.resolve({data:{status:'exists',source_id:id,product_id:id,tariff_id:id,expires_at:'2026-02-01T00:00:00Z'},error:null})}};
 let threw=false;try{await syncConfiguredClubBonusCascade(db,{orderId:id,userId:id,productId:id,tariffId:null,sourceEventKeyPrefix:'synthetic',throwOnReadError:true})}catch{threw=true}eq(threw,true);
});
Deno.test('postcommit refund/deleted/item revoke deny every projection before any side effect',async()=>{
 for(const loss of ['receipt_refunded','order_deleted','receipt_deleted','item_revoked','item_reduced']){
  let reads=0,network=0; const eligibilityCalls:any[]=[];
  const db:any={rpc(name:string,args:any){eq(name,'paid_fulfillment_intent_is_eligible');eligibilityCalls.push(args);return Promise.resolve({data:false,error:null})},from(){reads++;throw Error(loss)}};
  const h=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:()=>{network++;throw Error(loss)}});
  for(const stage of ['telegram','getcourse','secondary','documents','notification'] as const)eq(await h[stage](p(stage),id),'rejected');
  eq(reads,0);eq(network,0);eq(eligibilityCalls.length,5);eq(eligibilityCalls[0],{p_intent_id:id});
 }
});
Deno.test('eligibility read failure quarantines claim without external send or primary write',async()=>{
 const {executePaidProjection}=await import('../../supabase/functions/grant-access-for-order/paid_projection.ts');let finished:any=null;
 const db:any={rpc(name:string,args:any){if(name==='claim_paid_fulfillment_intent')return Promise.resolve({data:{claimed:true,id,stage:'telegram',payload:p('telegram'),claim_token:args.p_token},error:null});if(name==='paid_fulfillment_intent_is_eligible')return Promise.resolve({data:null,error:{message:'synthetic outage'}});finished=args;return Promise.resolve({data:true,error:null})},from(){throw Error('must not read or write')}};
 const h=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:()=>{throw Error('must not send')}});
 eq(await executePaidProjection(db,id,h),'unknown');eq(finished.p_outcome,'unknown');
});
Deno.test('worker existing realtime verifier fails closed before business reads',async()=>{
 let reads=0,verifies=0;
 for(const outcome of ['false','throw']){
  const worker=createPaidFulfillmentWorker({serviceKey:'synthetic-service',db(){reads++;throw Error('no business reads')},verifyRealtimeCredential:async()=>{verifies++;if(outcome==='throw')throw Error('synthetic auth outage');return false}});
  eq((await worker(new Request('https://synthetic.invalid',{method:'POST'}))).status,401);
  eq((await worker(new Request('https://synthetic.invalid',{method:'POST',headers:{'x-bepaid-webhook-realtime-cron-secret':'synthetic-candidate'}}))).status,401);
 }
 eq(reads,0);eq(verifies,2);
});
Deno.test('worker accepts verified existing realtime cron credential without service header',async()=>{
 let reads=0;
 const worker=createPaidFulfillmentWorker({serviceKey:'synthetic-service',db(){reads++;return {rpc(name:string,args:any){eq(name,'list_due_paid_fulfillment_operations');eq(args,{p_include_getcourse:false});return Promise.resolve({data:[],error:null})}}},verifyRealtimeCredential:async candidate=>candidate==='synthetic-existing-cron'});
 eq((await worker(new Request('https://synthetic.invalid',{method:'POST',headers:{'x-bepaid-webhook-realtime-cron-secret':'synthetic-existing-cron'}}))).status,200);eq(reads,1);
});
Deno.test('eligible partial order retains projections; other statuses have zero external effects',async()=>{
 for(const status of ['partial','pending','refunded','cancelled']){
  let calls=0;const h=createPaidProjectionHandlers(dbMock({status}),{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async(url)=>{calls++;return Response.json(String(url).endsWith('/getcourse-grant-access')?{ok:true,status:'success'}:{success:true})}});
  for(const stage of ['notification','documents','getcourse'] as const)eq(await h[stage](p(stage),id),status==='partial'&&stage==='getcourse'?'completed':'rejected');
  eq(calls,status==='partial'?1:0);
 }
});
Deno.test('known downstream 200 skips remain retryable and never claim completed delivery',async()=>{
 const cases: ReadonlyArray<readonly ['notification'|'documents',Record<string,unknown>]>= [
  ['notification',{skipped:'not_paid',status:'partial'}],
  ...['order_status_partial','order_status_pending','no_profile','template_missing','template_version_missing','order_not_found'].map(reason=>['documents',{status:'skipped',reason}] as const),
 ];
 const {executePaidProjection}=await import('../../supabase/functions/grant-access-for-order/paid_projection.ts');
 for(const [stage,response] of cases){
  const db:any=dbMock();let finished:any=null;
  db.rpc=(name:string,args:any)=>Promise.resolve(name==='claim_paid_fulfillment_intent'?{data:{claimed:true,id,stage,payload:p(stage),claim_token:args.p_token},error:null}:name==='paid_fulfillment_intent_is_eligible'?{data:true,error:null}:(finished=args,{data:true,error:null}));
  const handlers=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async()=>Response.json(response)});
  eq(await executePaidProjection(db,id,handlers),'rejected');eq(finished.p_outcome,'rejected');eq(db.mutations,[]);
 }
});
Deno.test('intentional document and notification policy noops are completed',async()=>{
 for(const [stage,response] of [
  ['documents',{status:'skipped',reason:'no_active_rule'}],
  ['documents',{status:'noop',reason:'flag:synthetic=false'}],
  ['documents',{status:'reused',document_id:id}],
  ['notification',{skipped:'notifications_suppressed'}],
 ] as const){
  const handlers=createPaidProjectionHandlers(dbMock(),{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async()=>Response.json(response)});
  eq(await handlers[stage](p(stage),id),'completed');
 }
});
Deno.test('deferred claim preserves partial intents then delivers once after paid without primary writes',async()=>{
 const state={status:'partial'};const db:any=dbMock(state);let attempts=0,network=0,done=false;
 db.rpc=(name:string,args:any)=>{
  if(name==='claim_paid_fulfillment_intent'){
   if(state.status!=='paid'||done)return Promise.resolve({data:{claimed:false},error:null});
   attempts++;return Promise.resolve({data:{claimed:true,id,stage:'documents',payload:p('documents'),claim_token:args.p_token},error:null});
  }
  if(name==='paid_fulfillment_intent_is_eligible')return Promise.resolve({data:true,error:null});
  eq(name,'finish_paid_fulfillment_intent');eq(args.p_outcome,'completed');done=true;return Promise.resolve({data:true,error:null});
 };
 const handlers=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async()=>{network++;return Response.json({status:'generated',document_id:id})}});
 const {executePaidProjection}=await import('../../supabase/functions/grant-access-for-order/paid_projection.ts');
 for(let i=0;i<10;i++)eq(await executePaidProjection(db,id,handlers),'not_claimed');
 eq(attempts,0);eq(network,0);state.status='paid';
 eq(await executePaidProjection(db,id,handlers),'completed');eq(await executePaidProjection(db,id,handlers),'not_claimed');
 eq(attempts,1);eq(network,1);eq(db.mutations,[]);
});
Deno.test('ready-operation lookup failure never dispatches anything',async()=>{
 let calls=0;const worker=createPaidFulfillmentWorker({serviceKey:'synthetic',db:()=>({rpc:()=>Promise.resolve({data:null,error:{message:'synthetic outage'}})}),dispatch:async()=>{calls++;throw Error('must not dispatch')}});
 eq((await worker(new Request('https://synthetic.invalid',{method:'POST',headers:{apikey:'synthetic'}}))).status,503);eq(calls,0);
});
Deno.test('Telegram prior-purchase read errors quarantine instead of granting fallback; verified notfound permits fallback',async()=>{
 const {executePaidProjection}=await import('../../supabase/functions/grant-access-for-order/paid_projection.ts');
 for(const failure of ['profiles','direct','module',null]){
  let network=0;let finish:any=null;
  const db:any={from(table:string){let module=false;const q:any={select(){return q},eq(){return q},is(){return q},not(){return q},neq(){return q},in(){return q},contains(){module=true;return q},order(){return q},range(){return Promise.resolve({data:[],error:failure===(module?'module':'direct')?{message:'synthetic query error'}:null})},maybeSingle(){return Promise.resolve({data:table==='orders_v2'?{id,user_id:id,product_id:id,status:'paid',offer_id:id,tariff_id:null}:{id,code:'synthetic',name:'Synthetic'},error:null})},then(resolve:any){return Promise.resolve(table==='profiles'?{data:[],error:failure==='profiles'?{message:'synthetic profile error'}:null}:{data:[{id,target_ref:id,duration_days:3,conditions:{condition_type:'prior_purchase',required_product_id:id}},{id,target_ref:id,duration_days:3,conditions:null}],error:null}).then(resolve)}};return q},rpc(name:string,args:any){if(name==='paid_fulfillment_intent_is_eligible')return Promise.resolve({data:true,error:null});if(name==='claim_paid_fulfillment_intent')return Promise.resolve({data:{claimed:true,id,stage:'telegram',payload:p('telegram'),claim_token:args.p_token},error:null});finish=args;return Promise.resolve({data:true,error:null})}};
  const handlers=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async()=>{network++;return Response.json({success:true})}});
  eq(await executePaidProjection(db,id,handlers),failure?'unknown':'completed');eq(finish.p_outcome,failure?'unknown':'completed');eq(network,failure?0:1);
 }
});
Deno.test('GetCourse tariff-only order uses existing handler snake_case contract without offer gate',async()=>{
 let calls=0;
 const db:any={rpc:async()=>({data:true,error:null}),from(table:string){return{select(){return this},eq(){return this},maybeSingle:async()=>({data:table==='orders_v2'?{id,user_id:id,product_id:id,status:'paid',tariff_id:id,offer_id:null}:{id,code:'synthetic',name:'Synthetic'},error:null})}}};
 const h=createPaidProjectionHandlers(db,{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async(url,init)=>{
  calls++;eq(String(url),'https://synthetic.invalid/functions/v1/getcourse-grant-access');eq(JSON.parse(String(init?.body)),{order_id:id,dry_run:false});
  // Existing handler resolves this order's configured tariff and reports its native success response.
  return Response.json({ok:true,status:'success',gc_order_id:'synthetic-deal'});
 }});
 eq(await h.getcourse({...p('getcourse'),offer_id:null,tariff_id:id},id),'completed');eq(calls,1);
});
Deno.test('GetCourse no-mapping is intentional no-op; errors and unproved success stay unknown',async()=>{
 for(const [response,expected] of [
  [{ok:true,status:'skipped',skipped_reason:'no_gc_offer',error_type:'no_gc_offer',error:'No GetCourse offer configured'},'completed'],
  [{ok:true,status:'skipped',skipped_reason:'no_email',error_type:'no_email',error:'No customer email'},'unknown'],
  [{ok:true,status:'failed',error:'synthetic provider failure'},'unknown'],
  [{ok:false,error:'synthetic auth failure'},'unknown'],
  [{success:true},'unknown'],
  [{ok:true,status:'dry_run',dry_run:true},'unknown'],
  [{ok:true,status:'success'},'completed'],
 ] as const){
  let calls=0;const h=createPaidProjectionHandlers(dbMock(),{url:'https://synthetic.invalid',serviceKey:'synthetic',fetch:async()=>{calls++;return Response.json(response)}});
  eq(await h.getcourse(p('getcourse'),id),expected);eq(calls,1);
 }
});
Deno.test('GetCourse release is closed and central effects omit its intent without fake completion',async()=>{
 const {PAID_GETCOURSE_RELEASED,buildPaidFulfillmentEffects}=await import('../../supabase/functions/_shared/paid-fulfillment-release.ts');
 eq(PAID_GETCOURSE_RELEASED,false);
 for(const getcourse of [true,false]){
  const effects=buildPaidFulfillmentEffects({telegram:true,getcourse,notifyCustomer:false});
  eq(effects.map(e=>e.stage),['secondary','telegram','documents','notification']);
 }
});
Deno.test('closed GetCourse dispatcher preserves pre-gate intents without claim and still runs other stages',async()=>{
 for(const state of ['pending','rejected']){
  const claimed:string[]=[];let calls=0;
  const db:any={from(){return{select(){return this},eq(){return this},order(){return Promise.resolve({data:[{id:'gated-id',stage:'getcourse',state},{id,stage:'notification',state:'pending'}],error:null})}}},rpc(name:string,args:any){if(name==='claim_paid_fulfillment_intent'){claimed.push(args.p_intent_id);return Promise.resolve({data:{claimed:true,id:args.p_intent_id,stage:'notification',payload:p('notification'),claim_token:args.p_token},error:null})}return Promise.resolve({data:true,error:null})}};
  const handler=async()=>{calls++;return 'completed' as const};
  const result=await dispatchPaidFulfillment(db,id,{getcourse:async()=>{throw Error('GC must not execute')},notification:handler,telegram:handler,secondary:handler,documents:handler});
  eq(claimed,[id]);eq(calls,1);eq(result.results.getcourse,'release_gated');eq(result.results.notification,'completed');eq(result.projection_status,'pending_review');
 }
});
Deno.test('closed GetCourse-only operation needs no runtime credentials and does not claim',async()=>{
 const db:any={from(){return{select(){return this},eq(){return this},order(){return Promise.resolve({data:[{id,stage:'getcourse',state:'pending'}],error:null})}}},rpc(){throw Error('must not claim')}};
 const result=await dispatchPaidFulfillment(db,id);eq(result.results.getcourse,'release_gated');eq(result.projection_status,'pending_review');
});
