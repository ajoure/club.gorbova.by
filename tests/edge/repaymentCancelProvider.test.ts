import {it,expect,vi,afterEach} from 'vitest';
vi.mock('../../supabase/functions/_shared/bepaid-credentials.ts',()=>({getBepaidCredsStrict:async()=>({}),isBepaidCredsError:()=>false,createBepaidAuthHeader:()=>'synthetic'}));
import {cancelReplacementProviders} from '../../supabase/functions/_shared/repayment-cancel-provider';
afterEach(()=>vi.unstubAllGlobals());
const row={id:'local-provider',provider:'bepaid',provider_subscription_id:'synthetic-provider'};
function db(){return {from:()=>({update:()=>({eq(){return this},select:async()=>({data:[{id:row.id}],error:null})})}),rpc:vi.fn(async()=>({data:true,error:null}))};}
it('GET/cancel/GET still holds checkout until last-charge reconciliation',async()=>{
 const states=['active',null,'canceled'];const calls:any[]=[];
 vi.stubGlobal('fetch',vi.fn(async(u:any,o:any)=>{calls.push([u,o]);return new Response(JSON.stringify({subscription:{state:states.shift()}}),{status:200})}));
 const d=db();await expect(cancelReplacementProviders(d,'synthetic-link',[row])).rejects.toThrow('repayment_cancel_requires_reconciliation');
 expect(calls.map(x=>x[1].method||'GET')).toEqual(['GET','POST','GET']);expect(calls[1][1].headers.RequestID).toBe('synthetic-link');expect(d.rpc).not.toHaveBeenCalled();
});
it('uncertain cancellation POST is never retried or activated',async()=>{
 const f=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({state:'active'}))).mockRejectedValueOnce(Error('timeout'));vi.stubGlobal('fetch',f);const d=db();
 await expect(cancelReplacementProviders(d,'synthetic-link',[row])).rejects.toThrow();expect(f).toHaveBeenCalledTimes(2);expect(d.rpc).not.toHaveBeenCalled();
});
