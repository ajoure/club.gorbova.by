import {describe,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {loadText} from './zg27-ingress-harness';
import {loadInstallmentRepaymentContext,quoteInstallmentRepayment} from '../../supabase/functions/_shared/installment-repayment-context';
const id='00000000-0000-4000-8000-000000000001';
const plan={model:'zg27_application_managed_v1',policy_version:'zg27-v1',tier:'repeat',offer_id:id,amounts_minor:[29667,29667,29666],total_minor:89000,interval_days:30,first_payment_delay_days:0,consent_contract:'hosted_recurring_v1'};
function fixture(){
 const order:any={id,user_id:'buyer',product_id:'e71c0dbb-baf2-4b6c-a950-bf0f728708af',tariff_id:'08059eb1-748a-4ad6-8283-e6f1efa2f40f',currency:'BYN',status:'partial',final_price:890,meta:{zg27_installment:structuredClone(plan),zg27_mandate_state:'setup_failed'},payments_v2:[{id:'payment',order_id:id,user_id:'buyer',provider:'bepaid',provider_payment_id:'receipt',status:'succeeded',amount:296.67,currency:'BYN'}]};
 const sub={id:'sub',order_id:id,user_id:'buyer',product_id:order.product_id,tariff_id:order.tariff_id,auto_renew:false,meta:{}};
 const db:any={from(table:string){let child=false;const values=()=>table==='orders_v2'?(child?[]:[order]):table==='subscriptions_v2'?[sub]:[];return {select(){return this;},eq(){return this;},in(){child=true;return this;},limit(){return this;},maybeSingle:async()=>({data:table==='orders_v2'?order:null,error:null}),then(r:any){return Promise.resolve({data:values(),error:null}).then(r);}};}};
 return {db,order};
}
describe('persisted hosted repayment',()=>{
 it('quotes factual debt and requires explicit one-cent concession',async()=>{const f=fixture();const ctx=await loadInstallmentRepaymentContext(f.db,id);expect(ctx.balance.remainingMinor).toBe(59333);expect(()=>quoteInstallmentRepayment(ctx,{payment_type:'subscription',count:2})).toThrow();expect(quoteInstallmentRepayment(ctx,{payment_type:'subscription',count:2,rounding_writeoff_confirmed:true})).toMatchObject({schedule_minor:[29666,29666],rounding_minor:1,remaining_minor:59332,original_order_id:id,changes_access:false});});
 it('rejects altered persisted contract',async()=>{const f=fixture();f.order.meta.zg27_installment.amounts_minor=[29666,29666,29668];await expect(loadInstallmentRepaymentContext(f.db,id)).rejects.toThrow('installment_agreement_requires_review');});
});
describe('free grant notification copy',()=>{
 it('renders email without payment/purchase copy and retains paid copy',()=>{
 const src=readFileSync('supabase/functions/_shared/transactional-email-templates/product-purchased.tsx','utf8');
 const React={createElement(type:any,props:any,...children:any[]):any {return typeof type==='function'?type({...props,children}):{type,props,children};}};
 const components=new Proxy({}, {get:(_,key)=>String(key)});
 const compiled=ts.transpileModule(src,{fileName:'template.tsx',compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React,target:ts.ScriptTarget.ES2022}}).outputText;
 const t=loadText(compiled,{'npm:react@18.3.1':React,'npm:@react-email/components@0.0.22':components}).exports.template;
 const free=JSON.stringify(t.component({freeGrant:true,productName:'Synthetic',paidAmount:99,paidAt:'2026-12-28',introHtml:'Оплата получена'}));
 expect(free).toContain('Вам открыт доступ: Synthetic');expect(free).not.toMatch(/оплат|покуп|приобрели/i);expect(t.subject({freeGrant:true,productName:'Synthetic',subjectOverride:'Оплата'})).toBe('Вам открыт доступ: Synthetic');
 expect(JSON.stringify(t.component({productName:'Synthetic'}))).toContain('Спасибо за покупку!');expect(t.subject({productName:'Synthetic'})).toBe('Оплата получена: Synthetic');
 });
 it('uses free Telegram copy without paid lines, retaining paid message',()=>{
 const src=readFileSync('supabase/functions/notify-order-purchased/index.ts','utf8');
 const expression=src.slice(src.indexOf('const text = freeGrant ?')+13,src.indexOf('\n\n        const { ok, data }',src.indexOf('const text = freeGrant ?')));
 const render=new Function('freeGrant','escapeHtml','productName','tariffPart','endLine','namePrefix','priceLine','orderLine','extra',`return ${expression}`);
 expect(render(true,(x:string)=>x,'Synthetic','','','','Оплачено','','')).toContain('Вам открыт доступ: Synthetic');expect(render(true,(x:string)=>x,'Synthetic','','','','Оплачено','','')).not.toMatch(/оплат|покуп|приобрели/i);expect(render(false,(x:string)=>x,'Synthetic','','','','','','')).toContain('Оплата получена!');
 });
});
