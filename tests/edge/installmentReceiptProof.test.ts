import {it,expect,vi} from 'vitest';
import {load} from './zg27-ingress-harness';
const tracking='repayment:synthetic:order:synthetic:attempt:synthetic';
const receipt={uid:'receipt-uid',status:'successful',type:'payment',amount:29666,currency:'BYN',paid_at:'2026-12-24T10:00:00Z',tracking_id:tracking};
function fixture(tx:any=receipt,status=200){
 const fetch=vi.fn(async()=>new Response(JSON.stringify({transaction:tx}),{status}));
 const h=load('supabase/functions/_shared/installment-receipt-proof.ts',{'./bepaid-credentials.ts':{getBepaidCredsStrict:async()=>({}),isBepaidCredsError:()=>false,createBepaidAuthHeader:()=> 'synthetic'}},{fetch,AbortSignal});
 return{fetch,prove:h.exports.proveReplacementReceipt};
}
it('proves a native slim successful SBS notification by exact UID GET, never by plan price',async()=>{
 const f=fixture();
 expect(await f.prove({}, {uid:receipt.uid,status:'successful',created_at:'2026-12-24T10:00:00Z'},tracking)).toMatchObject({amount:29666,type:'payment',paid_at:'2026-12-24T10:00:00.000Z'});
 expect(f.fetch).toHaveBeenCalledOnce();expect(f.fetch.mock.calls[0]).toMatchObject(['https://gateway.bepaid.by/transactions/receipt-uid',{method:'GET'}]);
});
it.each([{uid:'foreign'}, {type:'refund'},{status:'authorized'},{amount:null},{amount:0},{currency:'USD'},{paid_at:null},{tracking_id:'foreign'}])('rejects unproved or unrelated provider facts %s',async patch=>{
 const f=fixture({...receipt,...patch});await expect(f.prove({}, {uid:receipt.uid,status:'successful'},tracking)).rejects.toThrow('repayment_receipt_provider_mismatch');
});
it('provider outages are held and never turn into a receipt',async()=>{
 const f=fixture(null,503);await expect(f.prove({}, {uid:receipt.uid,status:'successful'},tracking)).rejects.toThrow('repayment_receipt_provider_unavailable');
 expect(f.fetch).toHaveBeenCalledOnce();
});
it('a complete signed one-time receipt needs no provider enrichment',async()=>{
 const f=fixture();expect(await f.prove({},receipt,tracking)).toMatchObject({amount:29666});expect(f.fetch).not.toHaveBeenCalled();
});
