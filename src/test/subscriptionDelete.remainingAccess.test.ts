import {describe,it,expect,vi} from 'vitest';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {loadDeletionRemainingAccess} from '../../supabase/functions/subscription-admin-actions/delete-access-policy';
const source=readFileSync('supabase/functions/subscription-admin-actions/index.ts','utf8');
const branch=source.slice(source.indexOf("      case 'delete': {"),source.indexOf("      case 'toggle_auto_renew':"));
const script=ts.transpileModule(`(async()=>{let result:any={},pendingPhysicalDelete=false,branchAuditId=null;switch('delete'){${branch}}return {result,pendingPhysicalDelete};})()`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;
function fixture(remaining:boolean,fail=false,patch:any={},guard:string|null=null){
 let siblingReads=0;
 const writes:any[]=[];const invokes=vi.fn(async()=>({data:{}}));const notify=vi.fn();const gc=vi.fn();
 const subscription={id:'deleted',user_id:'u',product_id:'prod',tariff_id:'tar',order_id:'order',auto_renew:false,products_v2:{telegram_club_id:'club'},tariffs:{getcourse_offer_id:'offer'},orders_v2:{customer_email:'synthetic@example.invalid',order_number:'synthetic'}};
 const sibling={id:'remaining',user_id:'u',order_id:'order',tariff_id:'tar',status:'active',access_start_at:'2020-01-01',access_end_at:'2099-01-01',products_v2:{telegram_club_id:'club'},...patch};
 const db={functions:{invoke:invokes},from(table:string){let kind='read';const q:any=new Proxy({}, {get(_t,k){if(k==='then')return (resolve:any)=>Promise.resolve(table==='subscriptions_v2'&&kind==='read'?{data:remaining && !(patch.concurrent && siblingReads++ > 0)?[sibling]:[],error:fail?{}:null}:['provider_subscriptions','subscription_payment_credentials'].includes(table)?{data:table===guard?[{id:'payment-link'}]:[],error:null}:{data:{id:'audit'},error:null}).then(resolve);if(['insert','update','delete'].includes(String(k)))return (value:any)=>{kind=String(k);writes.push({table,kind,value});return q};return ()=>q;}});return q;}};
 return {writes,invokes,notify,gc,run:()=>runInNewContext(script,{loadDeletionRemainingAccess,supabase:db,subscription,subscription_id:'deleted',adminUserId:'admin',beforeSnapshot:{status:'active'},executeRevoke:vi.fn(async()=>({revoked:!remaining})),writeLedgerEntry:vi.fn(async()=>({execution_key:'key'})),sendTelegramNotification:notify,cancelGetCourseOrder:gc,Date,console:{log(){},warn(){},error(){}}})};
}
describe('actual subscription delete branch',()=>{
 it('deletes duplicate but keeps remaining Telegram and shared GetCourse access',async()=>{const f=fixture(true);expect((await f.run()).pendingPhysicalDelete).toBe(true);expect(f.invokes).not.toHaveBeenCalled();expect(f.notify).not.toHaveBeenCalled();expect(f.gc).not.toHaveBeenCalled();});
 it('last source still revokes chat/channel and notifies',async()=>{const f=fixture(false);await f.run();expect(f.invokes).toHaveBeenCalledWith('telegram-revoke-access',expect.objectContaining({body:expect.objectContaining({reason:'subscription_deleted'})}));expect(f.notify).toHaveBeenCalledOnce();expect(f.gc).toHaveBeenCalledOnce();});
 it('same Telegram club from another order does not preserve unrelated GetCourse deal',async()=>{const f=fixture(true,false,{order_id:'other'});await f.run();expect(f.invokes).not.toHaveBeenCalled();expect(f.gc).toHaveBeenCalledOnce();});
 it('rechecks remaining access after cancellation for concurrent deletion',async()=>{const f=fixture(true,false,{concurrent:true});await f.run();expect(f.invokes).toHaveBeenCalledOnce();});
 for(const table of ['provider_subscriptions','subscription_payment_credentials'])it(`payment link blocks duplicate deletion: ${table}`,async()=>{const f=fixture(true,false,{},table);await expect(f.run()).rejects.toThrow('delete_remaining_access_payment_link_requires_review');expect(f.writes).toEqual([]);expect(f.invokes).not.toHaveBeenCalled();});
 it('read failure stops before cancellation or revoke',async()=>{const f=fixture(true,true);await expect(f.run()).rejects.toThrow('delete_remaining_access_lookup_failed');expect(f.writes).toEqual([]);expect(f.invokes).not.toHaveBeenCalled();});
});
