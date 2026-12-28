import { validateZg27InstallmentContract } from './zg27-installments.ts';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { moneyMinor, repaymentBalance, RepaymentPlanError, repaymentSchedule } from './installment-repayment-plan.ts';
import { loadInstallmentPaymentFamily } from './installment-payment-family-context.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function loadInstallmentRepaymentContext(db: SupabaseClient, orderId: string) {
  if (!UUID.test(orderId)) throw new RepaymentPlanError('invalid_order_id');
  const { data: order, error: orderError } = await db.from('orders_v2')
    .select('id,user_id,profile_id,product_id,tariff_id,status,currency,bepaid_subscription_id,final_price,meta,updated_at,responsible_user_id')
    .eq('id', orderId).maybeSingle();
  if (orderError) throw new RepaymentPlanError('repayment_read_failed');
  if (!order?.user_id || !order.product_id || !order.tariff_id || !['paid', 'partial'].includes(order.status)) {
    throw new RepaymentPlanError('paid_installment_not_found');
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- legacy JSON agreement is validated field by field below
  const orderMeta = order.meta as Record<string, any>;
  const graphResult = await db.from('installment_payments').select('id,user_id,order_id,subscription_id,payment_number,total_payments,amount,currency,status,due_date,updated_at,error_message').eq('order_id',order.id);
  const {data:graph,error:graphError}=graphResult;
  if(graphError)throw new RepaymentPlanError('repayment_read_failed');
  graph?.sort((a:any,b:any)=>a.payment_number-b.payment_number);
  const scheduleBacked=!orderMeta?.installment&&!!graph?.length;
  if(scheduleBacked && graph.some((x:any)=>x.user_id!==order.user_id||x.currency!==order.currency))throw new RepaymentPlanError('payment_identity_mismatch');
  let storedPlan = null;
  if (!orderMeta?.installment && !graph?.length && orderMeta?.zg27_installment) {
    try { storedPlan = validateZg27InstallmentContract(orderMeta.zg27_installment, order.product_id, order.tariff_id); }
    catch { throw new RepaymentPlanError('installment_agreement_requires_review'); }
    if (moneyMinor(order.final_price) !== storedPlan.total_minor || orderMeta.zg27_mandate_state !== 'setup_failed') throw new RepaymentPlanError('installment_snapshot_mismatch');
  }
  const agreement = storedPlan ? {model:'zg27_application_managed_v1',infinite:false,original_order_id:order.id,
    effective_total_byn:storedPlan.total_minor/100,billing_cycles:storedPlan.amounts_minor.length,per_payment_byn:storedPlan.amounts_minor[0]/100,interval_days:30} : scheduleBacked ? {model:'schedule_backed_installment_v1',infinite:false,original_order_id:order.id,
    effective_total_byn:Number(order.final_price),billing_cycles:graph.length,per_payment_byn:Number(graph[0].amount),interval_days:30} : orderMeta?.installment;
  const manual = agreement?.model === 'historical_manual_installment';
  if (orderMeta?.manual_review || !agreement || (!manual && !scheduleBacked && !storedPlan && agreement.model !== 'bepaid_finite_subscription')
      || agreement.infinite !== false || agreement.original_order_id !== order.id) {
    throw new RepaymentPlanError('installment_agreement_requires_review');
  }
  if (order.currency !== 'BYN' || !Number.isInteger(agreement.billing_cycles) || agreement.billing_cycles < 2) {
    throw new RepaymentPlanError('unsupported_installment_agreement');
  }
  const { data: subs, error: subError } = await db.from('subscriptions_v2')
    .select('id,order_id,user_id,product_id,tariff_id,status,meta,access_start_at,access_end_at,next_charge_at,auto_renew,updated_at')
    .eq('order_id', order.id).eq('user_id', order.user_id).eq('product_id', order.product_id).eq('tariff_id', order.tariff_id);
  if (subError) throw new RepaymentPlanError('repayment_read_failed');
  if (subs?.length !== 1) throw new RepaymentPlanError('installment_subscription_ambiguous');
  const sub = subs[0];
  if(scheduleBacked&&graph?.some((x:any)=>x.subscription_id!==sub.id))throw new RepaymentPlanError('installment_snapshot_mismatch');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- legacy JSON agreement is validated field by field below
  const subAgreement = (sub.meta as Record<string, any>)?.installment;
  if (!manual && !scheduleBacked && !storedPlan) for (const field of ['model', 'infinite', 'original_order_id', 'billing_cycles', 'per_payment_byn', 'effective_total_byn']) {
    if (subAgreement?.[field] !== agreement[field]) throw new RepaymentPlanError('installment_snapshot_mismatch');
  }
  const { data: providers, error: providerError } = await db.from('provider_subscriptions')
    .select('id,provider,provider_subscription_id,subscription_v2_id,order_id,user_id,state,meta,updated_at')
    .eq('subscription_v2_id', sub.id);
  if (providerError) throw new RepaymentPlanError('repayment_read_failed');
  if (manual) {
    const { data: saved, error: savedError } = await db.from('historical_manual_installments')
      .select('id,order_id,profile_id,user_id,first_payment_id,total_byn,per_payment_byn,interval_days,second_due_at')
      .eq('order_id', order.id).maybeSingle();
    if (savedError || !saved || saved.id !== orderMeta.historical_manual_agreement_id
      || saved.user_id !== order.user_id || saved.profile_id !== order.profile_id
      || Number(saved.total_byn) !== Number(agreement.effective_total_byn)
      || Number(saved.per_payment_byn) !== Number(agreement.per_payment_byn)
      || saved.first_payment_id !== agreement.first_payment_id || saved.interval_days !== agreement.interval_days
      || agreement.billing_cycles !== 2) throw new RepaymentPlanError('historical_manual_agreement_mismatch');
    if(providers?.length){
      const owned=await db.from('installment_replacement_links').select('order_id,provider_subscription_id').eq('order_id',order.id);
      if(owned.error||providers.some(p=>!p.provider_subscription_id||!owned.data?.some(x=>x.order_id===order.id&&x.provider_subscription_id===p.provider_subscription_id)))throw new RepaymentPlanError('historical_manual_agreement_mismatch');
    }
  } else if (!scheduleBacked && !storedPlan && !providers?.length) throw new RepaymentPlanError('installment_provider_missing');
  if (providers.some(p => p.provider !== 'bepaid' || p.user_id !== order.user_id || p.order_id !== order.id)) {
    throw new RepaymentPlanError('installment_provider_identity_mismatch');
  }
  const terminal = new Set(['canceled', 'cancelled', 'failed', 'expired', 'completed', 'terminated']);
  const liveProviders = providers.filter(p => !terminal.has(p.state));
  if (liveProviders.length > 1) throw new RepaymentPlanError('installment_multiple_live_mandates');
  if (liveProviders.some(p => !p.provider_subscription_id)) {
    throw new RepaymentPlanError('installment_live_mandate_identity_missing');
  }
  const family = await loadInstallmentPaymentFamily(db, order);
  if (family.orders[0]?.meta?.manual_review) throw new RepaymentPlanError('installment_agreement_requires_review');
  const payments = family.payments;
  const adjustment = await db.from('installment_rounding_adjustments').select('minor').eq('order_id',order.id).maybeSingle();
  if(adjustment.error)throw new RepaymentPlanError('repayment_read_failed');
  const writtenOffMinor=adjustment.data ? Number(adjustment.data.minor) : 0;
  if(writtenOffMinor!==0 && (writtenOffMinor!==1 || order.product_id!=='e71c0dbb-baf2-4b6c-a950-bf0f728708af' || !orderMeta?.zg27_installment))throw new RepaymentPlanError('repayment_rounding_not_allowed');
  const balance = repaymentBalance({ orderId: order.id, userId: order.user_id, currency: order.currency,
    total: Number(agreement.effective_total_byn)-writtenOffMinor/100, payments: payments.map(payment => ({ ...payment, order_id: order.id })) });
  const fingerprintInput = JSON.stringify({ graph, order: order.updated_at, sub: sub.updated_at,
    providers: providers.map(p => [p.id, p.updated_at, p.state]).sort(),
    family: family.orders.map(row => [row.id, row.meta?.parent_order_id, row.is_deleted]).sort(),
    payments: payments.map(p => [p.id, p.order_id, p.updated_at, p.status, p.amount, p.refunded_amount, p.is_deleted]).sort() });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fingerprintInput));
  const fingerprint = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  return { order, sub, providers, liveProviders, agreement, balance, fingerprint, graph, payments, writtenOffMinor };
}

export function quoteInstallmentRepayment(context: Awaited<ReturnType<typeof loadInstallmentRepaymentContext>>, input: {
  count?: number; payment_type: 'one_time' | 'subscription'; interval_days?: number; rounding_writeoff_confirmed?: boolean;
}) {
  if (!['one_time', 'subscription'].includes(input.payment_type)) throw new RepaymentPlanError('invalid_payment_type');

  const perPayment = moneyMinor(context.agreement.per_payment_byn);
  if (perPayment <= 0) throw new RepaymentPlanError('invalid_installment_amount');
  const count = input.payment_type==='one_time' ? 1 : input.count ?? Math.max(1, Math.ceil(context.balance.remainingMinor / perPayment));
  const remainingCycles = Math.max(1, context.agreement.billing_cycles-context.balance.paidCount);
  if(count>remainingCycles)throw new RepaymentPlanError('repayment_schedule_cannot_grow');
  const roundingAllowed=input.rounding_writeoff_confirmed===true;
  if(roundingAllowed && (input.payment_type!=='subscription'||context.writtenOffMinor))throw new RepaymentPlanError('repayment_rounding_not_allowed');
  const {scheduleMinor,roundingMinor}=repaymentSchedule(context.balance.remainingMinor,count,roundingAllowed,context.order.product_id==='e71c0dbb-baf2-4b6c-a950-bf0f728708af'&&!!context.order.meta?.zg27_installment);
  const intervalDays = input.interval_days ?? context.agreement.interval_days ?? 30;
  if (!Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 366) throw new RepaymentPlanError('invalid_repayment_interval');
  const uniform = scheduleMinor.every(n => n === scheduleMinor[0]);
  if (input.payment_type === 'subscription' && (count < 2 || !uniform)) {
    throw new RepaymentPlanError('autopay_requires_equal_remaining_payments');
  }
  return {
    contract_version: 1, replacement_v1:true, expected_schedule:context.graph||[], agreement_model: context.agreement.model, original_order_id: context.order.id, subscription_v2_id: context.sub.id,
    currency: context.order.currency, total_minor: context.balance.totalMinor,
    paid_minor: context.balance.paidMinor, paid_count: context.balance.paidCount,
    remaining_minor: context.balance.remainingMinor-roundingMinor, rounding_minor: roundingMinor, rounding_writeoff_confirmed: roundingAllowed, schedule_minor: scheduleMinor,
    interval_days: intervalDays, payment_type: input.payment_type,
    replaces_live_mandate: context.liveProviders.length > 0, fingerprint: context.fingerprint,
    replaces_provider_subscription_id: context.liveProviders[0]?.provider_subscription_id ?? null,
    preserves_purchase: true, changes_access: false,
  };
}
