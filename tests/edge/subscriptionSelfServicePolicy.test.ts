import {TextEncoder} from 'node:util';
import {describe,it,expect} from 'vitest';
import {load} from './zg27-ingress-harness';
const policy=load('supabase/functions/_shared/subscription-self-service.ts',{}).exports;
const id='00000000-0000-0000-0000-000000000001';
function fixture(signal:string,admin=false){
 const sub:any={id,user_id:'owner',product_id:'product',meta:{}};
 const row:any={id:'provider-row',provider_subscription_id:'synthetic-mandate',user_id:'owner',subscription_v2_id:id,state:'active',meta:{},raw_data:{plan:{infinite:true}}};
 const tables:Record<string,any[]>={subscriptions_v2:[sub],provider_subscriptions:[row]};
 if(signal==='installment')row.meta.installment={count:3};
 if(signal==='repayment')row.meta.repayment={original_order_id:id};
 if(signal==='finite')row.raw_data.plan.infinite=false;
 if(signal==='schedule')tables.installment_payments=[{id:'schedule',subscription_id:id}];
 if(signal==='contract')tables.installment_replacement_links=[{id:'contract',subscription_v2_id:id}];
 if(signal==='unknown')row.raw_data={};
 const writes:any[]=[];
 const db:any={auth:{getClaims:async()=>({data:{claims:{sub:"owner"}}}),getUser:async()=>({data:{user:{id:'owner'}}})},rpc:async()=>({data:admin}),from(table:string){
  const filters:Array<(r:any)=>boolean>=[];let value:any;let mutation=false;let single=false;
  const q:any={select:()=>q,eq:(k:string,v:any)=>{filters.push(r=>r[k]===v);return q;},in:(k:string,vs:any[])=>{filters.push(r=>vs.includes(r[k]));return q;},limit:()=>q,
   update:(v:any)=>{writes.push([table,v]);value=v;mutation=true;return q;},insert:(v:any)=>{writes.push([table,v]);mutation=true;return q;},
   single:()=>{single=true;return q;},maybeSingle:()=>{single=true;return q;},then:(resolve:any)=>{const a=(tables[table]||[]).filter(r=>filters.every(f=>f(r)));if(value)a.forEach(r=>Object.assign(r,value));return Promise.resolve({data:single?a[0]??null:mutation?[]:a,error:null}).then(resolve);}};return q;
 }};
 let providerCalls=0;
 const fetch=async()=>{providerCalls++;return Response.json({subscription:{id:row.provider_subscription_id,state:'canceled'}});};
 const h=load('supabase/functions/bepaid-cancel-subscriptions/index.ts',{
  'npm:@supabase/supabase-js@2':{createClient:()=>db},'../_shared/subscription-self-service.ts':policy,
  '../_shared/bepaid-credentials.ts':{getBepaidCredsStrict:async()=>({}),isBepaidCredsError:()=>false,createBepaidAuthHeader:()=> 'synthetic'},
 },{fetch});
 return {db,row,sub,tables,writes,calls:()=>providerCalls,call:(body:any)=>h.handler(new Request('https://synthetic.invalid',{method:'POST',headers:{Authorization:'Bearer synthetic'},body:JSON.stringify(body)}))};
}
describe('server installment self-service policy',()=>{
 it.each(['installment','repayment','finite','schedule','contract'])('%s blocks direct handler by both selectors and forged source',async(signal)=>{
  for(const body of [{subscription_ids:['synthetic-mandate'],source:'admin_cancel'},{subscription_v2_id:id,source:'user_card_change'}]){
   const f=fixture(signal);expect((await f.call(body)).status).toBe(403);expect(f.calls()).toBe(0);expect(f.writes).toEqual([]);
  }
 });
 it('ordinary monthly cancellation still reaches the provider',async()=>{const f=fixture('monthly');const r=await f.call({subscription_ids:['synthetic-mandate']});expect((await r.json()).canceled).toEqual(['synthetic-mandate']);expect(f.calls()).toBe(1);});
 it('server-verified administrator retains installment cancellation',async()=>{const f=fixture('installment',true);const r=await f.call({subscription_ids:['synthetic-mandate'],source:'user_self_cancel'});expect((await r.json()).canceled).toEqual(['synthetic-mandate']);expect(f.calls()).toBe(1);});
 it('unknown fails before any provider effect',async()=>{const f=fixture('unknown');expect((await f.call({subscription_ids:['synthetic-mandate']})).status).toBe(403);expect(f.calls()).toBe(0);});
 it('a mixed batch cannot partially cancel',async()=>{const f=fixture('installment');expect((await f.call({subscription_ids:['synthetic-mandate','other']})).status).toBe(403);expect(f.calls()).toBe(0);});
 it('another purchase by the same owner does not classify this subscription',async()=>{const f=fixture('monthly');expect(await policy.subscriptionKind(f.db,{subscriptionId:id,userId:'owner'})).toBe('monthly');});
 it.each(['cancel','change-payment-method','resume'])('subscription-actions blocks installment %s through the real handler',async action=>{
  const f=fixture('installment');let handler:any;
  load('supabase/functions/subscription-actions/index.ts',{
   'https://deno.land/std@0.168.0/http/server.ts':{serve:(h:any)=>{handler=h;}},
   'npm:@supabase/supabase-js@2':{createClient:()=>f.db},'../_shared/subscription-self-service.ts':policy,
  });
  const r=await handler(new Request('https://synthetic.invalid',{method:'POST',headers:{Authorization:'Bearer synthetic'},body:JSON.stringify({action,subscription_id:id})}));
  expect(r.status).toBe(403);expect(f.writes).toEqual([]);
 });
 it('missing infinite is monthly through its exact recurring tariff',async()=>{
  const f=fixture('unknown');f.sub.tariff_id='tariff';f.tables.tariffs=[{id:'tariff',product_id:'product'}];f.tables.tariff_offers=[{tariff_id:'tariff',meta:{recurring:{is_recurring:true}}}];
  expect(await policy.subscriptionKind(f.db,{subscriptionId:id,userId:'owner'})).toBe('monthly');
 });
 it('an exact archived order proves recurring type without matching by plan title',async()=>{
  const f=fixture('unknown');const order='00000000-0000-0000-0000-000000000002';f.row.meta.order_id=order;f.row.subscription_v2_id=null;f.tables.subscriptions_v2=[];
  f.tables._orders_orphan_cleanup_2026_05_backup=[{id:order,user_id:'owner',product_id:'product',snapshot:{id:order,user_id:'owner',product_id:'product',tariff_id:'tariff'}}];
  f.tables.tariffs=[{id:'tariff',product_id:'product'}];f.tables.tariff_offers=[{tariff_id:'tariff',meta:{recurring:{is_recurring:true}}}];
  expect(await policy.subscriptionKind(f.db,{providerId:'synthetic-mandate',userId:'owner'})).toBe('monthly');
  f.tables._orders_orphan_cleanup_2026_05_backup[0].snapshot.user_id='other';
  expect(await policy.subscriptionKind(f.db,{providerId:'synthetic-mandate',userId:'owner'})).toBe('unknown');
 });

 it('expired recurring provider evidence cannot turn a one-off purchase into monthly',async()=>{
  const f=fixture('monthly');f.row.state='expired';expect(await policy.subscriptionKind(f.db,{subscriptionId:id,userId:'owner'})).toBe('unknown');
 });
 it('cancel-trial refuses a customer installment before mutation',async()=>{
  const f=fixture('installment');f.sub.status='trial';f.sub.is_trial=true;
  const auth=load('supabase/functions/_shared/service-request-auth.ts',{},{TextEncoder}).exports;
  const h=load('supabase/functions/cancel-trial/index.ts',{'npm:@supabase/supabase-js@2':{createClient:()=>f.db},'../_shared/service-request-auth.ts':auth,'../_shared/subscription-self-service.ts':policy});
  const r=await h.handler(new Request('https://synthetic.invalid',{method:'POST',headers:{Authorization:'Bearer synthetic'},body:JSON.stringify({subscriptionId:id})}));expect(r.status).toBe(403);expect(f.writes).toEqual([]);expect(h.effects).not.toHaveBeenCalled();
 });

 it.each(['bepaid-create-subscription','stripe-create-customer-portal-session'])('%s refuses installment through its actual handler',async name=>{
  const f=fixture('installment');f.tables.profiles=[{id:'owner',user_id:'owner',meta:{}}];
  const h=load(`supabase/functions/${name}/index.ts`,{'npm:@supabase/supabase-js@2':{createClient:()=>f.db},'https://esm.sh/@supabase/supabase-js@2':{createClient:()=>f.db},'../_shared/subscription-self-service.ts':policy});
  const r=await h.handler(new Request('https://synthetic.invalid',{method:'POST',headers:{Authorization:'Bearer synthetic'},body:JSON.stringify({subscription_v2_id:id,explicit_user_choice:true})}));
  expect(r.status).toBe(403);expect((await r.json()).code).toBe('self_service_installment_blocked');expect(f.writes).toEqual([]);expect(h.effects).not.toHaveBeenCalled();
 });

 it('administrator cancellation retains the supplied audit source',async()=>{
  const f=fixture('installment',true);await f.call({subscription_ids:['synthetic-mandate'],source:'admin_cancel_unpaid_installment_draft'});
  expect(f.writes.some(([table,value])=>table==='audit_logs' && value.meta?.source==='admin_cancel_unpaid_installment_draft')).toBe(true);
 });

});
