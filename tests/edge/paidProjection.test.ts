import {it,expect,vi} from 'vitest';
import {executePaidProjection,type ProjectionHandlers} from '../../supabase/functions/grant-access-for-order/paid_projection';
it('does not execute an unclaimed or processing/unknown intent',async()=>{
  const handler=vi.fn();const db={rpc:vi.fn(async()=>({data:{claimed:false},error:null}))};
  const handlers={telegram:handler,getcourse:handler,secondary:handler,documents:handler,notification:handler} as ProjectionHandlers;
  expect(await executePaidProjection(db,'intent',handlers,'token')).toBe('not_claimed');expect(handler).not.toHaveBeenCalled();
});
it('uses only persisted payload and quarantines transport failures as unknown',async()=>{
  const handler=vi.fn(async()=>{throw new Error('transport lost after acceptance');});
  const calls:Record<string,unknown>[]=[];
  const db={rpc:vi.fn(async(name:string,args:Record<string,unknown>)=>{
    calls.push(args);return {data:name.startsWith('claim_')?{claimed:true,id:'intent',stage:'telegram',
      payload:{persisted:true},claim_token:'token'}:true,error:null};
  })};
  const handlers={telegram:handler,getcourse:handler,secondary:handler,documents:handler,notification:handler} as ProjectionHandlers;
  expect(await executePaidProjection(db,'intent',handlers,'token')).toBe('unknown');
  expect(handler).toHaveBeenCalledWith({persisted:true},'intent');expect(calls[1].p_outcome).toBe('unknown');
});
it('does not re-execute when recording the delivery outcome fails',async()=>{
  const handler=vi.fn(async()=> 'completed' as const);
  const db={rpc:vi.fn(async(name:string)=>({data:name.startsWith('claim_')?{claimed:true,id:'intent',
    stage:'notification',payload:{},claim_token:'token'}:false,error:null}))};
  const handlers={telegram:handler,getcourse:handler,secondary:handler,documents:handler,notification:handler} as ProjectionHandlers;
  await expect(executePaidProjection(db,'intent',handlers,'token')).rejects.toThrow('paid_projection_finish_uncertain');
  expect(handler).toHaveBeenCalledTimes(1);expect(db.rpc).toHaveBeenCalledTimes(2);
});
