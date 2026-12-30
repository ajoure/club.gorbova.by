import {it,expect} from 'vitest';
import {load} from './zg27-ingress-harness';
import {listPendingInstallments} from '../../supabase/functions/subscription-self-service-policy/pending-installments';
it('authenticates, ignores a forged owner and exposes only the owned safe DTO',async()=>{
 const calls:Array<[string,string,string]>=[];const oid='00000000-0000-0000-0000-000000000001';
 const tables:Record<string,any[]>={provider_subscriptions:[{id:'own',user_id:'owner',provider_subscription_id:'synthetic-bank',order_id:oid,subscription_v2_id:null,state:'redirecting',created_at:'2026-01-01',amount_cents:10000,currency:'BYN',meta:{},raw_data:{plan:{infinite:false}}},{id:'foreign',user_id:'other',state:'redirecting'}],orders_v2:[{id:oid,user_id:'owner',product_id:'product',tariff_id:'tariff',status:'pending',created_at:'2026-01-01',is_deleted:false}],subscriptions_v2:[],payments_v2:[],products_v2:[{id:'product',name:'Синтетический курс'}]};
 const db:any={auth:{getUser:async()=>({data:{user:{id:'owner'}}})},from(table:string){const filters:Array<[string,string]>=[];let start=0,end=999;const q:any={select:()=>q,order:()=>q,eq:(k:string,v:string)=>{calls.push([table,k,v]);filters.push([k,v]);return q;},range:(a:number,b:number)=>{start=a;end=b;return q;},limit:()=>q,then:(resolve:any)=>Promise.resolve({data:(tables[table]||[]).filter(r=>filters.every(([k,v])=>r[k]===v)).slice(start,end+1),error:null}).then(resolve)};return q;}};
 const h=load('supabase/functions/subscription-self-service-policy/index.ts',{'npm:@supabase/supabase-js@2':{createClient:()=>db},'./pending-installments.ts':{listPendingInstallments}});
 expect((await h.handler(new Request('https://synthetic.invalid',{method:'POST'}))).status).toBe(401);expect(calls).toEqual([]);
 const res=await h.handler(new Request('https://synthetic.invalid',{method:'POST',headers:{Authorization:'Bearer synthetic'},body:JSON.stringify({action:'pending-installments',user_id:'other'})}));
 expect(res.status).toBe(200);const body=await res.json();expect(body.items).toHaveLength(1);expect(Object.keys(body.items[0]).sort()).toEqual(['amount_cents','currency','key','product_name']);expect(JSON.stringify(body)).not.toContain('synthetic-bank');expect(JSON.stringify(body)).not.toContain('foreign');expect(calls.filter(([,k])=>k==='user_id').every(([, ,v])=>v==='owner')).toBe(true);expect(h.effects).not.toHaveBeenCalled();
});
