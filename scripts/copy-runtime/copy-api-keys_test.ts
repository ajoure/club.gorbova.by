const url='https://copy-test.supabase.co';
const source=await Deno.readTextFile(new URL('./copy-api-keys.ts',import.meta.url));
const {copyRuntimeEnv}=await import('data:application/typescript,'+encodeURIComponent(source.replace("'__GORBOVA_COPY_API_URL__'",JSON.stringify(url))));
Deno.test('runtime API keys: target bound, new defaults preferred, malformed config fails closed',()=>{
 const vars=['SUPABASE_URL','SUPABASE_ANON_KEY','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_PUBLISHABLE_KEYS','SUPABASE_SECRET_KEYS'];
 const prior=vars.map(k=>Deno.env.get(k));
 const rejects=(fn:()=>unknown)=>{let rejected=false;try{fn();}catch{rejected=true;}if(!rejected)throw Error('config_failed_open');};
 try{
  Deno.env.set('SUPABASE_URL',url);Deno.env.set('SUPABASE_ANON_KEY','legacy-anon');Deno.env.set('SUPABASE_SERVICE_ROLE_KEY','legacy-service');
  Deno.env.delete('SUPABASE_PUBLISHABLE_KEYS');Deno.env.delete('SUPABASE_SECRET_KEYS');
  if(copyRuntimeEnv('SUPABASE_ANON_KEY')!=='legacy-anon')throw Error('coexistence_failed');
  Deno.env.set('SUPABASE_PUBLISHABLE_KEYS',JSON.stringify({default:'sb_publishable_synthetic'}));
  Deno.env.set('SUPABASE_SECRET_KEYS',JSON.stringify({default:'sb_secret_synthetic'}));
  if(copyRuntimeEnv('SUPABASE_ANON_KEY')!=='sb_publishable_synthetic' || copyRuntimeEnv('SUPABASE_SERVICE_ROLE_KEY')!=='sb_secret_synthetic')throw Error('new_keys_not_selected');
  for(const raw of ['{','null','[]','{}',JSON.stringify({default:'sb_publishable_wrong_kind'})]){Deno.env.set('SUPABASE_SECRET_KEYS',raw);rejects(()=>copyRuntimeEnv('SUPABASE_SERVICE_ROLE_KEY'));}
  Deno.env.set('SUPABASE_URL','https://foreign.supabase.co');rejects(()=>copyRuntimeEnv('SUPABASE_ANON_KEY'));
 }finally{vars.forEach((k,i)=>prior[i]===undefined?Deno.env.delete(k):Deno.env.set(k,prior[i]!));}
});
