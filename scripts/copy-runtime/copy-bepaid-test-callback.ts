// Temporary OWN-COPY callback only. Never imported into a production handler.
import {COPY_TEST_URL,testTransaction} from './copy-bepaid-test-contract.ts';
import {authenticateBepaidWebhookRequest} from './bepaid-webhook-auth.ts';
const reply=(status:number,error:string)=>Response.json({error},{status});
function nativeHeaders(){
 let key=Deno.env.get('SUPABASE_SECRET_KEY');
 try{key ||= JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')||'{}').default;}catch{/* fail below */}
 key ||= Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
 if(!key)throw Error('native_service_not_configured');
 return {apikey:key,...(key.startsWith('sb_secret_')?{}:{Authorization:`Bearer ${key}`}), 'Content-Type':'application/json'};
}
export async function callback(req:Request):Promise<Response>{
 if(Deno.env.get('SUPABASE_URL')!==COPY_TEST_URL)return reply(503,'copy_target_required');
 if(req.method!=='POST')return reply(405,'callback_only');
 if(Number(req.headers.get('content-length')||0)>32768)return reply(413,'body_too_large');
 const raw=await req.text();if(new TextEncoder().encode(raw).length>32768)return reply(413,'body_too_large');
 try{
  const headers=nativeHeaders();
  const cfg=await fetch(COPY_TEST_URL+'/rest/v1/integration_instances?select=config&provider=eq.bepaid&status=in.(active,connected)',{headers,redirect:'error',signal:AbortSignal.timeout(7000)});
  if(!cfg.ok)return reply(503,'copy_service_unavailable');
  const rows=await cfg.json();if(!Array.isArray(rows)||rows.length!==1)return reply(503,'one_bepaid_instance_required');
  const c=rows[0].config;
  if(!c || !(c.test_mode===true||c.test_mode==='true') || !/^\d+$/.test(String(c.shop_id)) || !c.secret_key || c.secret_key==='fenced-by-gorbova-copy')return reply(503,'copy_test_config_required');
  // When RSA is supplied require it; do not silently prefer Basic over a bad signature.
  const authReq=req.headers.has('Content-Signature') ? new Request(req.url,{method:'POST',headers:{'Content-Signature':req.headers.get('Content-Signature')!}}) : req;
  const auth=await authenticateBepaidWebhookRequest(authReq,raw,{shopId:String(c.shop_id),secretKey:c.secret_key,publicKey:c.public_key||null});
  if(!auth.ok)return reply(401,'invalid_callback_auth');
  let tx;try{tx=testTransaction(JSON.parse(raw));}catch{return reply(422,'owned_test_transaction_required');}
  const payloadHash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw)))).map(x=>x.toString(16).padStart(2,'0')).join('');
  const result=await fetch(COPY_TEST_URL+'/rest/v1/rpc/copy_bepaid_test_accept',{method:'POST',headers,body:JSON.stringify({p_run:tx.run,p_tracking:tx.tracking,p_uid:tx.uid,p_status:tx.status,p_amount:tx.amount,p_currency:tx.currency,p_test:true,p_auth_method:auth.method,p_payload_sha256:payloadHash}),redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!result.ok)return reply(result.status===400?410:503,'test_run_not_accepted');
  const accepted=await result.json();
  if(accepted?.accepted!==true)return reply(410,'test_run_not_active');
  return Response.json({accepted:true,test:true,duplicate:accepted.duplicate===true});
 }catch{return reply(503,'copy_callback_unavailable');}
}
if(import.meta.main)Deno.serve(callback);
