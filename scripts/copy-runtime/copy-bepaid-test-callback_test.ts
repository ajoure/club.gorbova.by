import {callback} from './copy-bepaid-test-callback.ts';
import {COPY_TEST_URL} from './copy-bepaid-test-contract.ts';

Deno.test('callback denies foreign deployment, missing auth, live test flag and bad RSA without ledger writes', async()=>{
 const originalFetch=globalThis.fetch;
 const oldUrl=Deno.env.get('SUPABASE_URL'),oldKey=Deno.env.get('SUPABASE_SECRET_KEY');
 const tx={test:true,amount:100,currency:'BYN',type:'payment',uid:'synthetic-uid',status:'successful',tracking_id:'copy-bepaid-qa-'+'a'.repeat(32)};
 let writes=0,liveConfig=false,maskedConfig=false;
 globalThis.fetch=async (input)=>{
  if(String(input).includes('/integration_instances?'))return Response.json([{config:{shop_id:'123',secret_key:maskedConfig?'fenced-by-gorbova-copy':'synthetic-not-a-provider-key',test_mode:!liveConfig}}]);
  writes++;return Response.json({accepted:true,duplicate:false});
 };
 const request=(transaction=tx,headers:Record<string,string>={})=>new Request('https://synthetic-copy.invalid/functions/v1/copy-bepaid-test-callback',{method:'POST',headers,body:JSON.stringify({transaction})});
 const auth={Authorization:'Basic '+btoa('123:synthetic-not-a-provider-key')};
 const expect=async(r:Promise<Response>,s:number)=>{if((await r).status!==s)throw Error('wrong denial');};
 try{
  Deno.env.set('SUPABASE_URL','https://foreign.invalid');Deno.env.set('SUPABASE_SECRET_KEY','sb_secret_synthetic');
  await expect(callback(request()),503);
  Deno.env.set('SUPABASE_URL',COPY_TEST_URL);
  await expect(callback(request()),401);
  await expect(callback(request({...tx,test:false},auth)),422);
  await expect(callback(request(tx,{...auth,'Content-Signature':'invalid'})),401);
  liveConfig=true;await expect(callback(request(tx,auth)),503);liveConfig=false;
  maskedConfig=true;await expect(callback(request(tx,auth)),503);maskedConfig=false;
  if(writes!==0)throw Error('denied callback wrote ledger');
  await expect(callback(request(tx,auth)),200);
  if(Number(writes)!==1)throw Error('owned test callback did not write exactly once');
 }finally{
  globalThis.fetch=originalFetch;
  for(const [key,value] of [['SUPABASE_URL',oldUrl],['SUPABASE_SECRET_KEY',oldKey]])value===undefined?Deno.env.delete(key!):Deno.env.set(key!,value);
 }
});
