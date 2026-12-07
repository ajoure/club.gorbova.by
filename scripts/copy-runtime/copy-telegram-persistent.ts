// Own-copy Telegram transport only. No imports into Source or outbound capability.
export const TARGET_URL='__GORBOVA_COPY_API_URL__';
export const BOT_ID=5460222138;
const reply=(status:number,error:string)=>Response.json({ok:false,error},{status});
function serviceHeaders(){
 let key=Deno.env.get('SUPABASE_SECRET_KEY');
 try{key ||= JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')||'{}').default;}catch{/* fail closed below */}
 key ||= Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
 if(!key)throw Error('service_config_required');
 return {apikey:key,...(key.startsWith('sb_secret_')?{}:{Authorization:`Bearer ${key}`}), 'Content-Type':'application/json'};
}
async function boundedBody(req:Request){
 if(!req.body)throw Error('body_required');
 const reader=req.body.getReader();const chunks:Uint8Array[]=[];let size=0;let expired=false;
 const timer=setTimeout(()=>{expired=true;void reader.cancel();},3000);
 try{
  while(true){const {done,value}=await reader.read();if(expired)throw Error('body_deadline');if(done)break;size+=value.length;if(size>65536)throw Error('body_limit');chunks.push(value);}
  const body=new Uint8Array(size);let offset=0;for(const x of chunks){body.set(x,offset);offset+=x.length;}return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));
 }finally{clearTimeout(timer);await reader.cancel().catch(()=>{});reader.releaseLock();}
}
async function hash(text:string){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
async function equalSecret(a:string,b:string){
 const x=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(a)));const y=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(b)));let diff=0;for(let i=0;i<x.length;i++)diff|=x[i]^y[i];return diff===0;
}
export async function callback(req:Request):Promise<Response>{
 if(Deno.env.get('SUPABASE_URL')!==TARGET_URL)return reply(503,'copy_target_required');
 if(req.method!=='POST'||new URL(req.url).search)return reply(405,'callback_only');
 const secret=Deno.env.get('COPY_TELEGRAM_INGRESS_WEBHOOK_SECRET')||'';
 if(!/^[a-f0-9]{64}$/.test(secret))return reply(503,'copy_webhook_not_configured');
 if(!await equalSecret(req.headers.get('x-telegram-bot-api-secret-token')||'',secret))return reply(401,'invalid_webhook_secret');
 if(!req.headers.get('content-type')?.toLowerCase().startsWith('application/json'))return reply(415,'json_required');
 let body;try{body=await boundedBody(req);}catch{return reply(400,'bounded_json_required');}
 if(!body||typeof body!=='object'||Array.isArray(body)||!Number.isSafeInteger(body.update_id))return reply(422,'telegram_update_required');
 const nonce=Deno.env.get('COPY_TELEGRAM_INGRESS_TEST_NONCE')||'';
 if(!/^[a-f0-9]{32}$/.test(nonce)||Deno.env.get('COPY_TELEGRAM_INGRESS_MODE')!=='persistent_q382fae')return reply(503,'persistent_ingress_not_configured');
 let kind='ignored';let chatId:number|null=null;
 for(const value of Object.values(body)){const item=value as {chat?:{id?:number}};if(item&&typeof item==='object'&&Number.isSafeInteger(item.chat?.id)){chatId=item.chat!.id!;break;}}
 if(body.copy_qa_probe===true){if(body.update_id>=0||body.update_id< -2147483648||Object.keys(body).sort().join(',')!=='copy_qa_probe,update_id')return reply(422,'negative_probe_id_required');kind='probe';}
 else{
  if(body.update_id<0||body.update_id>Number.MAX_SAFE_INTEGER)return reply(422,'telegram_update_id_required');
  const m=body.message;
  if(m?.chat?.type==='private'&&m?.from?.is_bot!==true&&m?.from?.id===m.chat.id&&Number.isSafeInteger(m.chat.id)&&m.chat.id>0&&typeof m.text==='string'&&new RegExp('^/start(?:@ajoureDOC_bot)?\\s+copyqa_'+nonce+'$','i').test(m.text.trim())){kind='private_start';chatId=m.chat.id;}
 }
 try{
  // Non-exposed service-only ledger; raw payload never enters logs/responses.
  // q382fae: permanent receipt only, all update types, no Telegram outbound code.
  const retained=redactSecrets(body);
  const payloadHash=await hash(canonical(retained));
  const r=await fetch(TARGET_URL+'/rest/v1/rpc/copy_telegram_ingress_accept',{method:'POST',headers:serviceHeaders(),body:JSON.stringify({p_binding_nonce:nonce,p_bot_id:BOT_ID,p_update_id:body.update_id,p_kind:kind,p_chat_id:chatId,p_payload_sha256:payloadHash,p_payload:retained}),redirect:'error',signal:AbortSignal.timeout(7000)});
  if(!r.ok)return reply(503,'copy_ledger_unavailable');
  const result=await r.json();if(result?.accepted!==true)return reply(409,'update_identity_conflict');
  return Response.json({ok:true,accepted:true,test:true,duplicate:result.duplicate===true});
 }catch{return reply(503,'copy_callback_unavailable');}
}
export function redactSecrets(value:unknown):unknown{
 if(Array.isArray(value))return value.map(redactSecrets);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,/^(?:token|access_token|refresh_token|api_key|password|secret)$/i.test(k)?'[REDACTED_SECRET]':redactSecrets(v)]));
 if(typeof value==='string')return value.replace(/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g,'[REDACTED_BOT_TOKEN]').replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,'[REDACTED_API_KEY]');
 return value;
}
export function canonical(value:unknown):string{
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}';
 return JSON.stringify(value);
}
if(import.meta.main)Deno.serve(callback);
