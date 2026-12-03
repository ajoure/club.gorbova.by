const copyUrl = 'https://copy-test.supabase.co';
const source = await Deno.readTextFile(new URL('./copy-preview-access.ts', import.meta.url));
const { guardCopyHandler } = await import('data:application/typescript,' + encodeURIComponent(source.replace("'__GORBOVA_COPY_API_URL__'", JSON.stringify(copyUrl))));
const jwt = (role = 'service_role', ref = 'copy-test') => btoa('{}') + '.' + btoa(JSON.stringify({ role, ref })) + '.synthetic-signature';
Deno.test('copy requires native verification of a server JWT and fails closed', async () => {
  Deno.env.set('SUPABASE_URL', copyUrl);
  const originalFetch = globalThis.fetch;
  let nativeStatus = 401, nativeCalls = 0, called = 0, failNetwork = false;
  globalThis.fetch = async (input, init) => {
    nativeCalls++;
    if (String(input) !== copyUrl + '/rest/v1/profiles?select=id&limit=0' || init?.method !== 'HEAD'
      || init.redirect !== 'error' || init.cache !== 'no-store') throw new Error('unsafe_native_probe');
    const headers = new Headers(init.headers);
    if (headers.get('apikey') !== jwt() || headers.get('authorization') !== 'Bearer ' + jwt()) throw new Error('wrong_native_credential');
    if (failNetwork) throw new Error('synthetic_network_failure');
    return new Response(null, { status: nativeStatus });
  };
  try {
    const handler = guardCopyHandler(() => { called++; return new Response('called'); }, 'public-product');
    for (const header of ['', 'Bearer wrong', 'Bearer {"role":"service_role"}', 'Bearer ' + jwt('authenticated'), 'Bearer ' + jwt('service_role', 'other-project')]) {
      if ((await handler(new Request(copyUrl, { headers: { authorization: header } }))).status !== 403) throw new Error('client_allowed');
    }
    if (nativeCalls || called) throw new Error('noncandidate_reached_native_or_handler');
    if ((await handler(new Request(copyUrl, { method: 'OPTIONS' }))).status !== 204 || nativeCalls || called) throw new Error('options_called_original');
    const request = () => new Request(copyUrl, { headers: { authorization: 'Bearer ' + jwt() } });
    if ((await handler(request())).status !== 403 || called || nativeCalls !== 1) throw new Error('fabricated_role_without_valid_signature_allowed');
    nativeStatus = 204;
    if ((await handler(request())).status !== 200 || called !== 1) throw new Error('native_verified_server_rejected');
    failNetwork = true;
    if ((await handler(request())).status !== 403 || called !== 1) throw new Error('native_failure_opened_handler');
    Deno.env.delete('SUPABASE_URL');
    try { await handler(request()); throw new Error('mismatch_allowed'); }
    catch (e) { if (!(e instanceof Error) || e.message !== 'copy_preview_target_mismatch') throw e; }
  } finally { globalThis.fetch = originalFetch; Deno.env.delete('SUPABASE_URL'); }
});
Deno.test('QA identity needs native user and current private lease; outbound paths are always closed',async()=>{
 Deno.env.set('SUPABASE_URL',copyUrl);Deno.env.set('SUPABASE_ANON_KEY','synthetic-anon');
 const original=globalThis.fetch;let lease=true,userOk=true,calls=0,handled=0;
 const uid='ffffffff-0000-4000-8000-000000000004';
 const token=(iss=copyUrl+'/auth/v1')=>btoa('{}')+'.'+btoa(JSON.stringify({role:'authenticated',iss,sub:uid}))+'.synthetic';
 globalThis.fetch=async(input,init)=>{
  calls++;const url=String(input);
  if(url===copyUrl+'/auth/v1/user')return Response.json({id:uid},{status:userOk?200:401});
  if(url===copyUrl+'/rest/v1/rpc/copy_preview_is_qa_user'){
   if(init?.method!=='POST' || JSON.parse(String(init.body)).uid!==uid)throw Error('wrong_lease_probe');
   return Response.json(lease);
  }
  throw Error('unexpected_native_request');
 };
 try {
  const h=guardCopyHandler(()=>{handled++;return new Response('ok');},'public-product');
  const req=(t=token(),query='')=>new Request(copyUrl+'/functions/v1/public-product'+query,{headers:{authorization:'Bearer '+t}});
  if((await h(req())).status!==200 || handled!==1)throw Error('verified_QA_denied');
  lease=false;if((await h(req())).status!==403 || handled!==1)throw Error('removed_QA_allowed');
  lease=true;userOk=false;if((await h(req())).status!==403)throw Error('invalid_signature_allowed');
  userOk=true;const before=calls;if((await h(req(token('https://foreign.supabase.co/auth/v1')))).status!==403 || calls!==before)throw Error('foreign_issuer_probed');
  const config=guardCopyHandler(()=>{throw Error('config_handler_called');},'send-invoice');
  if((await config(req())).status!==503)throw Error('pending_provider_not_explicit');
  if((await h(req(token(),'?user_id=ffffffff-0000-4000-8000-000000000005'))).status!==403)throw Error('foreign_user_lookup_allowed');
  for(const name of ['bepaid-create-token','telegram-admin-chat','sms-send','process-scheduled-broadcasts','__unbound__']){
   const n=calls;const denied=guardCopyHandler(()=>{throw Error('outbound_handler_called');},name);
   if((await denied(new Request(copyUrl,{headers:{authorization:'Bearer '+jwt()}}))).status!==403 || calls!==n)throw Error('outbound_reached_native_or_handler');
  }
 } finally {globalThis.fetch=original;Deno.env.delete('SUPABASE_URL');Deno.env.delete('SUPABASE_ANON_KEY');}
});

Deno.test('reviewed catalog and AI projections are GET-only and keep lease/subject/default-deny boundaries',async()=>{
 Deno.env.set('SUPABASE_URL',copyUrl);Deno.env.set('SUPABASE_ANON_KEY','synthetic-anon');
 const prior=globalThis.fetch,uid='ffffffff-0000-4000-8000-000000000004';let lease=true,native=0,handled=0;
 const token=btoa('{}')+'.'+btoa(JSON.stringify({role:'authenticated',iss:copyUrl+'/auth/v1',sub:uid}))+'.synthetic';
 globalThis.fetch=async input=>{native++;if(String(input).endsWith('/auth/v1/user'))return Response.json({id:uid});if(String(input).endsWith('/rpc/copy_preview_is_qa_user'))return Response.json(lease);throw Error('unexpected_native');};
 try{
  for(const name of ['public-product-by-slug','ai-access-status']){
   const h=guardCopyHandler(()=>{handled++;return new Response('ok');},name);
   const req=(method='GET',query='')=>new Request(copyUrl+'/functions/v1/'+name+query,{method,headers:{authorization:'Bearer '+token}});
   const before=handled;if((await h(req())).status!==200 || handled!==before+1)throw Error('reviewed_projection_denied');
   for(const method of ['POST','PATCH','DELETE']){const n=native,c=handled;if((await h(req(method))).status!==403 || native!==n || handled!==c)throw Error('projection_write_reached_native_or_handler');}
   lease=false;const c=handled;if((await h(req())).status!==403 || handled!==c)throw Error('expired_projection_lease_allowed');lease=true;
   if(name==='public-product-by-slug' && (await h(req('GET','?user_id=ffffffff-0000-4000-8000-000000000005'))).status!==403)throw Error('foreign_pricing_subject_allowed');
  }
  const no=guardCopyHandler(()=>{throw Error('payment_executed');},'bepaid-create-token');if((await no(new Request(copyUrl,{headers:{authorization:'Bearer '+token}}))).status!==403)throw Error('payment_opened');
 }finally{globalThis.fetch=prior;Deno.env.delete('SUPABASE_URL');Deno.env.delete('SUPABASE_ANON_KEY');}
});

Deno.test('new secret API key requires Native verification; public or forged keys never authorize', async () => {
  Deno.env.set('SUPABASE_URL',copyUrl);
  const prior=globalThis.fetch; let nativeStatus=401, calls=0, handled=0;
  globalThis.fetch=async (input,init)=>{
    calls++;
    const headers=new Headers(init?.headers);
    if(String(input)!==copyUrl+'/rest/v1/profiles?select=id&limit=0' || init?.method!=='HEAD' || headers.get('apikey')!=='sb_secret_synthetic' || headers.has('authorization')) throw Error('unsafe_key_probe');
    return new Response(null,{status:nativeStatus});
  };
  try {
    const h=guardCopyHandler(()=>{handled++; return new Response('ok');},'public-product');
    const req=(key='sb_secret_synthetic')=>new Request(copyUrl,{headers:{apikey:key}});
    if((await h(req('sb_publishable_synthetic'))).status!==403 || calls) throw Error('publishable_key_authorized');
    if((await h(req())).status!==403 || handled || calls!==1) throw Error('forged_key_authorized');
    nativeStatus=204;
    if((await h(req())).status!==200 || handled!==1 || Number(calls)!==2) throw Error('valid_native_key_denied');
    nativeStatus=401;
    if((await h(req())).status!==403 || handled!==1) throw Error('revoked_key_cached');
    const blocked=guardCopyHandler(()=>{throw Error('outbound');},'telegram-admin-chat');
    const before=calls;if((await blocked(req())).status!==403 || calls!==before) throw Error('key_opened_outbound');
  } finally {globalThis.fetch=prior; Deno.env.delete('SUPABASE_URL');}
});
