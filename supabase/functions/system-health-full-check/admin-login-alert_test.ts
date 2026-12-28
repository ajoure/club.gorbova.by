import { dispatchAdminLoginAlerts, deliveryOutcome, loginAlertText, type LoginAlert } from './admin-login-alert.ts';
const assert = (v: unknown) => {if(!v) throw Error('assertion failed');};
const e: LoginAlert = {id:'fixture-event',attempt_id:'fixture-attempt',account_label:'<fixture>',occurred_at:'2026-01-01T10:00:00Z',address:'192.0.2.1',device:'device\nline',is_test:false,chat_id:'fixture-chat',bot_id:'fixture-bot'};
Deno.test('plain text, Minsk time, bounded untrusted device and explicit check',()=>{
 const s=loginAlertText(e);assert(s.includes('13:00:00'));assert(s.includes('device line'));assert(!s.includes(e.id));assert(!s.includes(e.chat_id));
 assert(loginAlertText({...e,is_test:true}).includes('ПРОВЕРКА'));assert(loginAlertText({...e,device:'a'.repeat(10000)}).length<1500);
});
Deno.test('only definitive API responses allow receipt or retry',()=>{
 assert(deliveryOutcome(200,{ok:true,result:{message_id:123}}).outcome==='sent');
 assert(deliveryOutcome(429,{ok:false,error_code:429,parameters:{retry_after:900}}).retryAfter===900);
 for(const c of [400,401,403,404,429]) assert(deliveryOutcome(c,{ok:false,error_code:c}).outcome==='rejected');
 for(const [status,body] of [[200,{ok:true}],[500,{ok:false,error_code:500}],[403,null],[429,{error_code:429}],[200,{ok:true,result:{message_id:'1'}}]]) assert(deliveryOutcome(Number(status),body).outcome==='uncertain');
});
function fixture(claim: LoginAlert | null = e, finish=true, token='fixture-token') {
 let claimed=false;const results: unknown[]=[];
 const db={rpc:async(name: string,args?:unknown)=>{if(name==='claim_admin_login_alert_v1') {const data=claimed?null:claim;claimed=true;return {data,error:null};}results.push(args);return {data:finish,error:null};},
 from:()=>({select:()=>({eq:()=>({eq:()=>({maybeSingle:async()=>({data:{bot_token_encrypted:token},error:null})})})})})};
 return {db,results};
}
Deno.test('targeted single send and durable receipt',async()=>{
 const f=fixture();let calls=0;
 const transport=async(_url:unknown,init?:RequestInit)=>{calls++;const b=JSON.parse(String(init?.body));assert(b.chat_id===e.chat_id);assert(!b.parse_mode);return new Response(JSON.stringify({ok:true,result:{message_id:42}}));};
 assert(await dispatchAdminLoginAlerts(f.db,transport as typeof fetch)==='batch_complete');assert(calls===1);
 assert((f.results[0] as {outcome:string}).outcome==='sent');
});
Deno.test('timeout is uncertain and stops batch; no automatic replay',async()=>{
 const f=fixture();let calls=0;await dispatchAdminLoginAlerts(f.db,(async()=>{calls++;throw Error('fixture network error');}) as typeof fetch);
 assert(calls===1);assert((f.results[0] as {outcome:string}).outcome==='uncertain');
});
Deno.test('missing bot never dispatches, receipt failure stops work',async()=>{
 const f=fixture(e,true,'');let calls=0;await dispatchAdminLoginAlerts(f.db,(async()=>{calls++;throw Error('must not fetch');}) as typeof fetch);
 assert(calls===0);assert((f.results[0] as {outcome:string}).outcome==='not_dispatched');
 const g=fixture(e,false);assert(await dispatchAdminLoginAlerts(g.db,(async()=>new Response(JSON.stringify({ok:true,result:{message_id:1}}))) as typeof fetch)==='receipt_unavailable');
});

Deno.test('missing recipient binding is visible and never sends',async()=>{
 let sends=0;const db={rpc:async()=>({data:{blocked:'recipient_unavailable'},error:null})};
 assert(await dispatchAdminLoginAlerts(db,(async()=>{sends++;throw Error('must not fetch');}) as typeof fetch)==='recipient_unavailable');assert(sends===0);
});
