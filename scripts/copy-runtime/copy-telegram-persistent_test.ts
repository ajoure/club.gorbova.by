import {callback,TARGET_URL,canonical,redactSecrets} from './copy-telegram-persistent.ts';
const assert=(x:unknown)=>{if(!x)throw Error('assertion');};
const nonce='a'.repeat(32),secret='b'.repeat(64);
function config(){Deno.env.set('SUPABASE_URL',TARGET_URL);Deno.env.set('COPY_TELEGRAM_INGRESS_MODE','persistent_q382fae');Deno.env.set('COPY_TELEGRAM_INGRESS_TEST_NONCE',nonce);Deno.env.set('COPY_TELEGRAM_INGRESS_WEBHOOK_SECRET',secret);Deno.env.set('SUPABASE_SECRET_KEY','sb_secret_offline');}
function req(data:unknown,key=secret){return new Request('https://copy.invalid',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':key},body:JSON.stringify(data)});}
Deno.test('persistent mode authenticates before input/DB and remains own-copy only',async()=>{
 config();const old=globalThis.fetch;globalThis.fetch=()=>{throw Error('network_forbidden');};
 try{
  assert((await callback(req({update_id:1},'bad'))).status===401);
  assert((await callback(req({update_id:1,message:{text:'x'.repeat(65537)}}))).status===400);
  Deno.env.set('COPY_TELEGRAM_INGRESS_MODE','wrong');assert((await callback(req({update_id:1}))).status===503);
  Deno.env.set('SUPABASE_URL','https://foreign.invalid');assert((await callback(req({update_id:1}))).status===503);
 }finally{globalThis.fetch=old;}
});
Deno.test('private starts, clients and non-message updates persist; reordered retries never duplicate',async()=>{
 config();const old=globalThis.fetch;const ledger=new Map<number,string>();const seen:any[]=[];
 globalThis.fetch=async(url,init)=>{
  assert(url===TARGET_URL+'/rest/v1/rpc/copy_telegram_ingress_accept');const p=JSON.parse(String(init?.body));seen.push(p);const prior=ledger.get(p.p_update_id);ledger.set(p.p_update_id,prior||p.p_payload_sha256);return Response.json({accepted:!prior||prior===p.p_payload_sha256,duplicate:!!prior});
 };
 try{
  const start={update_id:101,message:{from:{id:12345,is_bot:false},chat:{id:12345,type:'private'},text:' /start@ajoureDOC_bot  copyqa_'+nonce+'\n'}};
  let r=await callback(req(start));assert(r.status===200);assert(seen.at(-1).p_kind==='private_start');
  const reordered={message:{text:start.message.text,chat:start.message.chat,from:start.message.from},update_id:101};r=await callback(req(reordered));assert(r.status===200&&(await r.json()).duplicate===true);
  r=await callback(req({update_id:102,message:{chat:{id:9876,type:'private'},text:'Client fixture'}}));assert(r.status===200);assert(seen.at(-1).p_chat_id===9876&&seen.at(-1).p_payload.message.text==='Client fixture');
  r=await callback(req({update_id:103,message_reaction:{chat:{id:-4321},new_reaction:[]}}));assert(r.status===200);assert(seen.at(-1).p_chat_id===-4321&&seen.at(-1).p_kind==='ignored');
  assert(ledger.size===3);assert(!('p_window_end' in seen[0]));
 }finally{globalThis.fetch=old;}
});
Deno.test('canonical hashing is independent of object order but preserves array order',()=>{
 assert(canonical({z:1,a:{d:2,b:3}})===canonical({a:{b:3,d:2},z:1}));assert(canonical([1,2])!==canonical([2,1]));
});

Deno.test('managed-bot credentials are not retained in payloads',()=>{
 const sanitized=redactSecrets({managed_bot:{token:'fixture_sensitive_value',bot:{id:123}},message:{text:'ordinary client message'}}) as any;
 assert(sanitized.managed_bot.token==='[REDACTED_SECRET]'&&sanitized.message.text==='ordinary client message');
});
