import {describe,it,expect,vi,beforeEach} from 'vitest';
import {cardRemovalKind,assertCardRemovalAllowed} from './cardRemovalPolicy';
const f=vi.hoisted(()=>({rows:[] as Array<{id:string;status:string;user_id:string;payment_method_id:string}>,kind:'monthly',fail:false,calls:[] as string[]}));
vi.mock('@/integrations/supabase/client',()=>({supabase:{from:()=>{
 const filters:Array<[string,string]>=[];const q={select:()=>q,eq:(k:string,v:string)=>{filters.push([k,v]);return q;},order:()=>q,range:async(a:number,b:number)=>({data:f.rows.filter(row=>filters.every(([k,v])=>row[k as keyof typeof row]===v)).slice(a,b+1),error:f.fail?{message:'offline'}:null})};return q;
},functions:{invoke:async(_name:string,{body}:{body:{subscription_id:string}})=>{f.calls.push(body.subscription_id);return {data:{kind:f.kind},error:null};}}}}));
beforeEach(()=>{f.rows=[];f.kind='monthly';f.fail=false;f.calls=[];});
const row=(status='active',card='card')=>({id:'synthetic-subscription',user_id:'owner',payment_method_id:card,status});
describe('exact card removal policy',()=>{
 it.each(['active','trial','past_due','redirecting','pending'])('refuses unlinking a card with %s installment, including MIT',async status=>{f.rows=[row(status)];f.kind='installment';expect(await cardRemovalKind('owner','card')).toBe('installment');await expect(assertCardRemovalAllowed('owner','card')).rejects.toThrow('Рассрочка: списания по графику');});
 it('unrelated installments do not restrict an unlinked card',async()=>{f.rows=[row('active','other-card')];f.kind='installment';await expect(assertCardRemovalAllowed('owner','card')).resolves.toBeUndefined();expect(f.calls).toEqual([]);});
 it('only monthly subscriptions retain card removal',async()=>{f.rows=[row()];await expect(assertCardRemovalAllowed('owner','card')).resolves.toBeUndefined();});
 it.each(['unknown','read failure'])('fails closed on %s and mutation rechecks',async kind=>{f.rows=[row()];if(kind==='read failure')f.fail=true;else f.kind=kind;await expect(assertCardRemovalAllowed('owner','card')).rejects.toThrow('поддержку');});
 it('completed subscriptions do not hold the card',async()=>{f.rows=[row('expired')];f.kind='installment';expect(await cardRemovalKind('owner','card')).toBe('unlinked');});
 it('reads past the first page',async()=>{f.rows=Array.from({length:501},(_,i)=>({...row(),id:`synthetic-${i}`}));expect(await cardRemovalKind('owner','card')).toBe('monthly');expect(f.calls).toHaveLength(501);});
});
