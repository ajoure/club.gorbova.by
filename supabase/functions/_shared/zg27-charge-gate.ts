import { isRetryExhausted, resolveEffectiveRetryPolicy } from './renewal-retry-policy.ts';
import { ZG27_PRODUCT_ID } from './zg27-policy.ts';
import { resolveZg27DebtToken } from './zg27-debt-proof.ts';
export async function zg27ChargeGate(db:any,row:any,run:string,source:'cron'|'manual',dry=false,authorized=false) {
  const o=await db.from('orders_v2').select('product_id,meta').eq('id',row.order_id).single();
  if(o.error||!o.data?.product_id)return {applicable:true,allowed:false,reason:'charge_order_unavailable'};
  if(o.data.product_id!==ZG27_PRODUCT_ID&&!o.data.meta?.zg27_installment)return {applicable:false,allowed:true};
  if(source==='cron'&&!dry&&!authorized)return {applicable:true,allowed:false,reason:'cron_auth_required'};
  if(!await resolveZg27DebtToken(db,row.subscription_id,row.id))return {applicable:true,allowed:false,reason:'debt_proof'};
  const result=await db.rpc('claim_zg27_charge_v1',{p_id:row.id,p_run:run,p_source:source,p_dry_run:dry});
  if(result.error||!result.data)return {applicable:true,allowed:false,reason:'gate_unavailable'};
  return {applicable:true,...result.data};
}

/** Admin-only caller performs auth before invoking this read-only report. */
export async function previewZg27Charges(db:any) {
 const run=crypto.randomUUID(), rows:any[]=[], selected=new Set<string>(); let count=0,minor=0;
 for(let offset=0;;offset+=200){
  const page=await db.from('installment_payments').select('*,subscriptions_v2(meta)').eq('status','pending').lte('due_date',new Date().toISOString()).order('due_date').order('id').range(offset,offset+199);
  if(page.error||!page.data)throw Error('preview_unavailable');
  for(const row of page.data){const decision=await zg27ChargeGate(db,row,run,'cron',true);if(decision.applicable){
    const attempts=row.charge_attempts||0, wait=[0,1,4,24,72][Math.min(attempts,4)]*3600000;
    if(offset+page.data.indexOf(row)>=50){decision.allowed=false;decision.reason='outside_cron_window';}
    else if(isRetryExhausted(attempts,resolveEffectiveRetryPolicy(row.subscriptions_v2?.meta))||(attempts>0&&row.last_attempt_at&&Date.parse(row.last_attempt_at)+wait>Date.now())){decision.allowed=false;decision.reason='retry_policy';}
    if(decision.allowed){
      if(selected.has(row.order_id)){decision.allowed=false;decision.reason='one_per_order';}
      else if(count>=decision.available_count||minor+decision.amount_minor>decision.available_minor){decision.allowed=false;decision.reason='simulated_limit';}
      else {selected.add(row.order_id);count++;minor+=decision.amount_minor;}
    }
    rows.push({installment_id:row.id,order_id:row.order_id,amount_minor:Math.round(Number(row.amount)*100),due_date:row.due_date,...decision});}}
  if(page.data.length<200)break;
 }
 return {dry_run:true,dispatch:false,proposed_count:count,proposed_minor:minor,rows};
}

export async function authorizeZg27Dispatch(db:any,claim:string,payment:string) {
 const r=await db.rpc('authorize_zg27_dispatch_v1',{p_claim:claim,p_payment:payment});
 if(r.error||r.data!==true)throw Error('zg27_dispatch_closed');
}
