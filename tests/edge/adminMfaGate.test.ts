import { describe, expect, it, vi } from 'vitest';
import { withAdminMfaGate } from '../../supabase/functions/_shared/admin-mfa-gate';
const jwt = 'synthetic.jwt.token';
function fixture(status: unknown={ allowed:true,required:false }, ok=true) {
 const handler=vi.fn(async()=>new Response('handled'));
 const fetcher=vi.fn(async()=>new Response(JSON.stringify(status),{status:ok?200:401}));
 const env=(name:string)=>name==='SUPABASE_URL'?'https://auth.example.invalid':name==='SUPABASE_ANON_KEY'?'synthetic-public-key':undefined;
 return { handler,fetcher,run:withAdminMfaGate(handler,{ env,fetch:fetcher as unknown as typeof fetch }) };
}
describe('server MFA actor entry boundary',()=>{
 it('blocks before service-role handler when aal2 is not trusted',async()=>{
  const f=fixture({allowed:false,required:true});expect((await f.run(new Request('https://app.example.invalid',{headers:{authorization:`Bearer ${jwt}`}}))).status).toBe(403);expect(f.handler).not.toHaveBeenCalled();
 });
 it('forwards exactly the caller token for server verification, without claiming decoded authority',async()=>{
  const f=fixture();expect((await f.run(new Request('https://app.example.invalid',{headers:{authorization:`Bearer ${jwt}`}}))).status).toBe(200);
  expect(f.fetcher).toHaveBeenCalledWith('https://auth.example.invalid/rest/v1/rpc/admin_mfa_status',expect.objectContaining({headers:expect.objectContaining({authorization:`Bearer ${jwt}`})}));expect(f.handler).toHaveBeenCalledOnce();
 });
 it.each([undefined,'Bearer opaque-cron-secret'])('retains existing non-JWT authentication: %s',async authorization=>{
  const f=fixture();await f.run(new Request('https://app.example.invalid',{headers:authorization?{authorization}:{}}));expect(f.fetcher).not.toHaveBeenCalled();expect(f.handler).toHaveBeenCalledOnce();
 });
 it('keeps OPTIONS in the original handler',async()=>{
  const f=fixture();await f.run(new Request('https://app.example.invalid',{method:'OPTIONS',headers:{authorization:`Bearer ${jwt}`}}));expect(f.fetcher).not.toHaveBeenCalled();expect(f.handler).toHaveBeenCalledOnce();
 });
 it.each([{allowed:false}, {}, {allowed:'true'}])('fails closed on a denied or malformed status',async status=>{
  const f=fixture(status);expect((await f.run(new Request('https://app.example.invalid',{headers:{authorization:`Bearer ${jwt}`}}))).status).toBe(403);expect(f.handler).not.toHaveBeenCalled();
 });
 it('does not run protected work on failed JWT verification or database errors',async()=>{
  const f=fixture(undefined,false);expect((await f.run(new Request('https://app.example.invalid',{headers:{authorization:`Bearer ${jwt}`}}))).status).toBe(503);expect(f.handler).not.toHaveBeenCalled();
 });
});
