import {assertEquals} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {handleThreeDsFinalize} from './three_ds_writer.ts';
const PAID='2026-05-15T12:00:00.000Z';
type Row=Record<string,any>;
async function run(input:{sub?:Row;subs?:Row[];tariff?:Row;oldTariff?:Row;meta?:Row;order?:Row;hold?:string;replay?:boolean},expectedCalls=1){
  const order={id:'order',user_id:'user',product_id:'product',tariff_id:'new',status:'paid',meta:input.meta||{},...input.order};
  const tables:Record<string,Row[]>={orders_v2:[order],payments_v2:[{id:'receipt',order_id:'order',
    status:'succeeded',provider:'bepaid',paid_at:PAID}],products_v2:[{id:'product',code:'course',entitlement_mode:'subscription_based'}],
    subscriptions_v2:input.subs || (input.sub?[{id:'sub',user_id:'user',product_id:'product',auto_renew:false,...input.sub}]:[]),
    tariffs:[{id:'new',access_days:30,amount:200,...input.tariff},...(input.oldTariff?[input.oldTariff]:[])]};
  let writes=0,intentReads=0;const calls:any[]=[];
  const db:any={from:(table:string)=>{
    if(table==='paid_fulfillment_intents')intentReads++;
    const filters:Array<(row:Row)=>boolean>=[];const b:any={select:()=>b,order:()=>b,limit:()=>b,
      eq:(key:string,value:any)=>{filters.push(r=>r[key]===value);return b;},
      is:(key:string,value:any)=>{filters.push(r=>(r[key]??null)===value);return b;},
      in:(key:string,values:any[])=>{filters.push(r=>values.includes(r[key]));return b;},
      maybeSingle:async()=>({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r)))[0]||null,error:null}),
      then:(resolve:any)=>resolve({data:(tables[table]||[]).filter(r=>filters.every(f=>f(r))),error:null}),
      insert:()=>{writes++;throw new Error('legacy primary insert forbidden');},
      update:()=>{writes++;throw new Error('legacy primary update forbidden');}};return b;
    },rpc:async(name:string,args:any)=>{
      calls.push({name,args});assertEquals(name,'commit_paid_primary_fulfillment');
      if(input.hold)return {data:{kind:'manual_review',operation_id:'op',entitlement_id:null,subscription_id:null,access_end_at:null,intents:[],reason:input.hold},error:null};
      return {data:{kind:input.replay?'replay':'committed',operation_id:'00000000-0000-4000-8000-000000000001',
        entitlement_id:'ent',subscription_id:'sub',access_start_at:args.p_plan.window.start,
        access_end_at:args.p_plan.window.end,intents:[]},error:null};
    }};
  // Delayed callback must use the paid clock, not the current processing date.
  const outcome=await handleThreeDsFinalize('order',{supabase:db,now:new Date('2026-05-18T12:00:00Z')});
  assertEquals(writes,0);assertEquals(calls.length,expectedCalls);
  if(input.hold)assertEquals(intentReads,0);
  return {outcome,plan:calls[0]?.args.p_plan};
}
for(const fixture of [
  {name:'paid trial conversion',input:{order:{is_trial:true,trial_end_at:'2026-05-20T12:00:00.000Z',paid_amount:100}},kind:'bootstrap_created',start:'2026-05-20T12:00:00.000Z',end:'2026-06-19T12:00:00.000Z',next:'2026-06-16T12:00:00.000Z',rule:'three_ds_duration'},
  {name:'new recurring',input:{},kind:'bootstrap_created',start:PAID,end:'2026-06-14T12:00:00.000Z',next:'2026-06-11T12:00:00.000Z',rule:'three_ds_duration'},
  {name:'same-tariff future',input:{sub:{status:'active',tariff_id:'new',access_end_at:'2026-05-20T12:00:00.000Z'}},kind:'extended',
    start:'2026-05-20T12:00:00.000Z',end:'2026-06-19T12:00:00.000Z',next:'2026-06-16T12:00:00.000Z',rule:'three_ds_duration'},
  {name:'past-due expired',input:{sub:{status:'past_due',tariff_id:'new',access_end_at:'2026-05-10T12:00:00.000Z'}},kind:'extended',
    start:PAID,end:'2026-06-14T12:00:00.000Z',next:'2026-06-11T12:00:00.000Z',rule:'three_ds_duration'},
  {name:'tariff change proration',input:{sub:{status:'active',tariff_id:'old',access_end_at:'2026-05-25T12:00:00.000Z'},oldTariff:{id:'old',amount:100,access_days:30}},kind:'extended',
    start:PAID,end:'2026-06-19T12:00:00.000Z',next:'2026-06-16T12:00:00.000Z',rule:'three_ds_proration'},
  {name:'existing SBS missing entitlement',input:{sub:{status:'active',tariff_id:'new',access_end_at:'2026-05-25T12:00:00.000Z',meta:{bepaid_subscription_id:'sbs'}},meta:{bepaid_subscription_id:'sbs'}},kind:'incomplete_subscription_completed',
    start:PAID,end:'2026-05-25T12:00:00.000Z',next:'2026-05-22T12:00:00.000Z',rule:'three_ds_existing'},
]){
  Deno.test('bePaid atomic planner semantic regression: '+fixture.name,async()=>{
    const {outcome,plan}=await run(fixture.input);
    assertEquals(outcome.kind,fixture.kind);assertEquals(plan.window.start,fixture.start);
    assertEquals(plan.window.end,fixture.end);assertEquals(plan.window.rule,fixture.rule);
    assertEquals('next_charge_at_suggested' in outcome?outcome.next_charge_at_suggested:undefined,fixture.next);
  });
}
for(const months of [6,9,12])Deno.test('bePaid atomic fixed course '+months+' months retains financing boundary',async()=>{
  const expected=months===6?'2027-06-10T20:59:59.000Z':months===9?'2027-09-10T20:59:59.000Z':'2027-12-10T20:59:59.000Z';
  const {outcome,plan}=await run({tariff:{meta:{course_access:{kind:'course_end_calendar_months',end_date:'2026-12-10',months,timezone:'Europe/Minsk'}}}});
  assertEquals(plan.window.end,expected);assertEquals(plan.window.rule,'fixed_course');
  assertEquals('next_charge_at_suggested' in outcome?outcome.next_charge_at_suggested:undefined,null);
});

Deno.test('bePaid atomic planner preserves multi-SBS review before RPC or any legacy write',async()=>{
  const {outcome}=await run({meta:{bepaid_subscription_id:'sbs'},subs:[
    {id:'a',user_id:'user',product_id:'product',status:'active',meta:{bepaid_subscription_id:'sbs'}},
    {id:'b',user_id:'user',product_id:'product',status:'past_due',meta:{bepaid_subscription_id:'sbs'}}]},0);
  assertEquals(outcome.kind,'manual_review_multi_candidate_sbs');
});

Deno.test('bePaid atomic reuse with no persisted end stays in manual review without grant',async()=>{
 const {outcome}=await run({sub:{status:'active',tariff_id:'new',order_id:'order',access_end_at:null}},0);
 assertEquals(outcome.kind,'manual_review_existing_subscription_incomplete');
});

Deno.test('bePaid atomic subscription planner preserves proration and reattachment metadata',async()=>{
 const prorated=await run({sub:{status:'active',tariff_id:'old',access_end_at:'2026-05-25T12:00:00.000Z',meta:{preserve:true}},oldTariff:{id:'old',amount:100,access_days:30}});
 assertEquals(prorated.plan.subscription.record.meta.proration,{old_tariff_id:'old',new_tariff_id:'new',remaining_days:10,bonus_days:5});
 assertEquals(prorated.plan.subscription.record.meta.preserve,true);
 const reattached=await run({sub:{status:'past_due',tariff_id:'new',access_end_at:'2026-05-10T12:00:00.000Z'}});
 assertEquals(reattached.plan.subscription.record.meta.reattached_from_order_id,'order');
 assertEquals(reattached.plan.subscription.record.meta.reattached_at,PAID);
});

Deno.test('bePaid atomic paid trial conversion keeps fixed course end rather than relative duration',async()=>{
 const {plan}=await run({order:{is_trial:true,trial_end_at:'2026-05-20T12:00:00.000Z',paid_amount:100},tariff:{meta:{course_access:{kind:'course_end_calendar_months',end_date:'2026-12-10',months:6,timezone:'Europe/Minsk'}}}});
 assertEquals(plan.window.start,'2026-05-20T12:00:00.000Z');
 assertEquals(plan.window.end,'2027-06-10T20:59:59.000Z');
 assertEquals(plan.window.rule,'fixed_course');
});

for(const reason of ['legacy_window_unproven','missing_projection'] as const)Deno.test('bePaid atomic 3DS hold ACK does not claim granted: '+reason,async()=>{
 const {outcome}=await run({hold:reason});
 assertEquals(outcome,{kind:'manual_review',operation_id:'op',reason});
});

Deno.test('bePaid atomic 3DS committed/replay retains ownership while GetCourse release gate omits its intent',async()=>{
 for(const replay of [false,true]){
  const {outcome,plan}=await run({replay});
  assertEquals(outcome.paid_fulfillment?.owner,'paid_primary');
  assertEquals(outcome.paid_fulfillment?.kind,replay?'replay':'committed');
  assertEquals(plan.effects.filter((effect:any)=>effect.stage==='getcourse').length,0);
  assertEquals(outcome.kind,replay?'skip_already_processed':'bootstrap_created');
 }
});
