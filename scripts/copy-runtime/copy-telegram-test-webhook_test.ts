import {callback,TARGET_URL,BOT_ID} from './copy-telegram-test-webhook.ts';
const assert=(ok:unknown,message='assertion')=>{if(!ok)throw Error(message);};
const SECRET='a'.repeat(64),NONCE='b'.repeat(32);
function configure(){Deno.env.set('SUPABASE_URL',TARGET_URL);Deno.env.set('COPY_TELEGRAM_TEST_WEBHOOK_SECRET',SECRET);Deno.env.set('COPY_TELEGRAM_TEST_START_NONCE',NONCE);Deno.env.set('SUPABASE_SECRET_KEY','sb_secret_offline_fixture');}
function request(body:unknown,secret=SECRET){return new Request('https://copy-test.invalid'+'/functions/v1/copy-telegram-test-webhook',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret},body:JSON.stringify(body)});}
Deno.test('callback authenticates before input/DB, bounds bodies and requires exact own target',async()=>{
 configure();const original=globalThis.fetch;let calls=0;globalThis.fetch=()=>{calls++;throw Error('network_forbidden');};
 try{
  assert((await callback(request({update_id:-1,copy_qa_probe:true},'bad'))).status===401);
  assert((await callback(new Request('https://copy-test.invalid',{method:'GET'}))).status===405);
  assert((await callback(request({update_id:-1,copy_qa_probe:true,extra:true}))).status===422);
  assert((await callback(request({update_id:-1}))).status===422);
  assert((await callback(request({update_id:1,copy_qa_probe:true}))).status===422);
  assert((await callback(request({update_id:1,text:'x'.repeat(65537)}))).status===400);
  const stalled=new Request('https://copy-test.invalid',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':SECRET},body:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"update_id":1}'));}}),duplex:'half'} as RequestInit);
  assert((await callback(stalled)).status===400);
  Deno.env.set('SUPABASE_URL','https://foreign.supabase.co');assert((await callback(request({update_id:1}))).status===503);assert(calls===0);
 }finally{globalThis.fetch=original;}
});
Deno.test('transport stores only minimal identities; nonce-private start candidate never sends or creates profiles',async()=>{
 configure();const original=globalThis.fetch;const ledger=new Map<number,string>();let calls=0;
 globalThis.fetch=async(input,init)=>{
  assert(input===TARGET_URL+'/rest/v1/rpc/copy_telegram_test_accept');assert(init?.method==='POST'&&init?.redirect==='error');
  const p=JSON.parse(String(init?.body));assert(p.p_bot_id===BOT_ID);assert(Object.keys(p).sort().join(',')==='p_bot_id,p_chat_id,p_kind,p_payload_sha256,p_update_id');
  const duplicate=ledger.has(p.p_update_id);const prior=ledger.get(p.p_update_id);ledger.set(p.p_update_id,prior||p.p_payload_sha256);calls++;
  if(p.p_update_id===2)assert(p.p_kind==='ignored'&&p.p_chat_id===null);
  if(p.p_update_id===3)assert(p.p_kind==='private_start'&&p.p_chat_id===54321);
  return Response.json({accepted:!prior||prior===p.p_payload_sha256,duplicate});
 };
 try{
  const p={update_id:-1234,copy_qa_probe:true};let response=await callback(request(p));assert(response.status===200&&(await response.json()).duplicate===false);
  response=await callback(request(p));assert(response.status===200&&(await response.json()).duplicate===true);
  response=await callback(request({update_id:2,message:{chat:{id:12345,type:'private'},from:{id:12345,is_bot:false},text:'/start'}}));assert(response.status===200);
  response=await callback(request({update_id:3,message:{chat:{id:54321,type:'private'},from:{id:54321,is_bot:false},text:'/start copyqa_'+NONCE}}));assert(response.status===200);
  assert(calls===4&&ledger.size===3);
 }finally{globalThis.fetch=original;}
});
