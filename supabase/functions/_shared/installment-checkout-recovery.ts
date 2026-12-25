import { getBepaidCredsStrict, isBepaidCredsError, createBepaidAuthHeader } from './bepaid-credentials.ts';
import { RepaymentPlanError } from './installment-repayment-plan.ts';

/** A GET proves only this exact mandate. Missing counters/identity are not zero. */
export async function inspectReplacementProvider(db:any, link:any, owned:any) {
  const id=owned.provider_subscription_id;
  if(typeof id!=='string'||!/^sbs_[A-Za-z0-9_-]+$/.test(id))throw new RepaymentPlanError('repayment_recovery_bank_proof_required');
  const creds=await getBepaidCredsStrict(db);
  if(isBepaidCredsError(creds))throw new RepaymentPlanError('repayment_provider_unavailable');
  const response=await fetch(`https://api.bepaid.by/subscriptions/${encodeURIComponent(id)}`,{headers:{Authorization:createBepaidAuthHeader(creds),Accept:'application/json'},signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw new RepaymentPlanError('repayment_recovery_bank_proof_required');
  const body=await response.json();const remote=body.subscription||body;
  const amount=Number(remote.plan?.amount??remote.plan?.plan?.amount);
  const count=remote.paid_billing_cycles;
  const cadence=remote.plan?.plan||remote.plan;
  const state=String(remote.state||remote.status||'').toLowerCase();
  const url=String(remote.checkout_url||remote.redirect_url||'');
  if(remote.id!==id||remote.tracking_id!==`repayment:${link.id}:order:${owned.order_id}:attempt:${owned.checkout_attempt_id}`
    ||count===null||count===undefined||Number(count)!==0||!Number.isInteger(Number(count))
    ||['successful','settled','authorized'].includes(String(remote.last_transaction?.status||'').toLowerCase())
    ||!Number.isSafeInteger(amount)||amount!==Number(owned.schedule_minor?.[0])||remote.plan?.currency!=='BYN'
    ||remote.plan?.infinite!==false||Number(remote.plan?.billing_cycles)!==owned.schedule_minor?.length
    ||Number(cadence?.interval)!==Number(owned.interval_days)||cadence?.interval_unit!=='day'
    ||!['pending','redirecting','canceled','cancelled','expired','failed'].includes(state))throw new RepaymentPlanError('repayment_recovery_bank_proof_required');
  if(['pending','redirecting'].includes(state)&&(!/^https:\/\/checkout\.bepaid\.by\//.test(url)||(owned.checkout_url&&url!==owned.checkout_url)))throw new RepaymentPlanError('repayment_recovery_bank_proof_required');
  return {id,state,tracking_id:remote.tracking_id,amount,currency:'BYN',zero_paid:true,checkout_url:url,billing_cycles:remote.plan.billing_cycles,interval_days:Number(cadence.interval),infinite:false};
}

/** Authenticated payments editor is supplied by the existing canonical writer. */
export async function recoverInstallmentCheckout(db:any,actor:string,orderId:string,evidence='') {
  const selected=await db.from('installment_replacement_links').select('*').eq('order_id',orderId).order('created_at',{ascending:false}).limit(1).maybeSingle();
  if(selected.error||!selected.data)throw new RepaymentPlanError('repayment_recovery_not_found');
  const owned=selected.data;
  const found=await db.from('payment_links').select('*').eq('id',owned.link_id).maybeSingle();
  if(found.error||found.data?.meta?.repayment?.original_order_id!==orderId)throw new RepaymentPlanError('repayment_recovery_identity');
  let mode='not_dispatched';let proof:any={};
  if(owned.provider_dispatched_at||owned.provider_subscription_id||owned.checkout_url){
    if(owned.provider_subscription_id){proof=await inspectReplacementProvider(db,found.data,owned);mode=['pending','redirecting'].includes(proof.state)?'bank_pending':'bank_terminal';}
    else {mode='bank_document';if(!/^BANKCASE:[A-Za-z0-9._:-]{3,150}$/.test(evidence))throw new RepaymentPlanError('repayment_recovery_bank_proof_required');}
  }
  const result=await db.rpc('recover_installment_replacement_v1',{p_actor:actor,p_link:owned.link_id,p_mode:mode,p_evidence:evidence,p_proof:proof});
  if(result.error)throw new RepaymentPlanError(/^repayment_[a-z_]+$/.test(result.error.message)?result.error.message:'repayment_recovery_failed');
  return result.data;
}
