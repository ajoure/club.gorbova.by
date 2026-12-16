import { dedupeExtendedByOrders } from './extended_by_orders_dedupe.ts';
import { cappedZg27Merge } from '../_shared/zg27-access-policy.ts';
import { buildPaidPrimaryPlan, type JsonRecord, type PaidPrimaryExpected, type PaidPrimaryPlan } from './paid_primary_plan.ts';

export interface PaidPrimaryRecordContext {
  orderId: string; productCode: string; tariffId: string | null; now: Date;
  accessStart: Date; accessEnd: Date; durationDays: number; zg27End: Date | null;
  windowRule: 'tariff_duration' | 'calendar_month' | 'fixed_course' | 'zg27_fixed' | 'paid_addon' | 'persisted_recovery';
  orderBasedOnly: boolean; exactExisting: boolean; staff: boolean;
  paymentMethodId: string | null; shouldAutoRenew: boolean; recurringSnapshot: unknown;
  recurringAmount: number; currency: string;
  newSubscriptionStatus: string; newSubscriptionEnd: Date; newSubscriptionNextCharge: Date | null;
  extensionNextCharge: string;
}
/** Existing order-meta financing contract; no provider call or new charge semantics. */
export function planInternalInstallmentSubscription(expected:PaidPrimaryExpected,start:Date,end:Date):PaidPrimaryPlan['subscription']|null {
 const meta=expected.order.meta as JsonRecord||{};
 if(meta.zg27_installment||!Number.isFinite(Number(meta.installment_count))||Number(meta.installment_count)<2)return null;
 const count=Number(meta.installment_count),per=Number(meta.installment_per_payment_amount_byn);
 const nested=meta.installment as JsonRecord||{},interval=Number(nested.interval_days??30),delay=Number(nested.first_payment_delay_days??0);
 if(!Number.isInteger(count)||!Number.isFinite(per)||per<=0||!Number.isFinite(interval)||interval<=0||!Number.isFinite(delay)||delay<0)
  throw new Error('paid_primary_installment_contract_invalid');
 if(expected.subscription)return {mode:'none',record:{}};
 return {mode:'insert',record:{status:'active',billing_type:'mit',auto_renew:false,tariff_id:expected.order.tariff_id??null,
  access_start_at:start.toISOString(),access_end_at:end.toISOString(),payment_method_id:null,next_charge_at:null,
  meta:{source:'bepaid_link_order_installment_fallback',order_id:expected.order.id,installment_count:count,model:'internal_installment'}}};
}
/** Read-free plan construction. Identity, financial proof and CAS are SQL-owned. */
export function planPaidPrimaryRecords(expected: PaidPrimaryExpected, ctx: PaidPrimaryRecordContext): PaidPrimaryPlan {
  const ent=expected.entitlement, sub=expected.subscription;
  const now=ctx.now.toISOString();
  const oldEntMeta=ent?.meta && typeof ent.meta==='object' ? ent.meta as JsonRecord : {};
  const legacy=!!ent && ent.product_id==null;
  const entRecord:JsonRecord={
    ...(ent ? {id:ent.id} : {}),product_code:ctx.productCode,status:'active',
    expires_at:ent ? cappedZg27Merge(ent.expires_at as string|null,ctx.accessEnd,ctx.zg27End) : ctx.accessEnd.toISOString(),
    meta:{...oldEntMeta,granted_by:legacy?'legacy_product_id_backfill':'primary_order_fulfillment',
      granted_at:now,...(legacy?{legacy_product_id_backfilled:true}:{}),...(ctx.tariffId?{tariff_id:ctx.tariffId}:{})},
  };
  let subscription:PaidPrimaryPlan['subscription']={mode:'none',record:{}};
  if(ctx.orderBasedOnly&&!ctx.zg27End)subscription=planInternalInstallmentSubscription(expected,ctx.accessStart,ctx.accessEnd)||subscription;
  if (!ctx.orderBasedOnly) {
    const old=sub?.meta && typeof sub.meta==='object' ? sub.meta as JsonRecord : {};
    if (sub) {
      const dedupe=dedupeExtendedByOrders(old.extended_by_orders,ctx.orderId);
      const record:JsonRecord={id:sub.id,status:'active',tariff_id:ctx.tariffId,access_end_at:ctx.accessEnd.toISOString(),
        next_charge_at:ctx.extensionNextCharge,
        meta:{...old,extended_by_orders:dedupe.next,last_extension_at:now,last_extension_days:ctx.durationDays,
          ...(ctx.exactExisting?{last_extension_mode:'exact_existing'}:{
            recurring_amount:old.recurring_amount||ctx.recurringAmount,
            recurring_currency:old.recurring_currency||ctx.currency,
            recurring_snapshot:old.recurring_snapshot||ctx.recurringSnapshot})}};
      if (ctx.tariffId && sub.tariff_id!==ctx.tariffId) record.tariff_id=ctx.tariffId;
      if (!ctx.exactExisting && !sub.payment_method_id && ctx.paymentMethodId) {
        record.payment_method_id=ctx.paymentMethodId;record.auto_renew=ctx.shouldAutoRenew;
      }
      subscription={mode:'update',record};
    } else {
      if (ctx.exactExisting) throw new Error('paid_primary_exact_target_missing');
      subscription={mode:'insert',record:{status:ctx.newSubscriptionStatus,
        access_start_at:ctx.accessStart.toISOString(),access_end_at:ctx.newSubscriptionEnd.toISOString(),
        next_charge_at:ctx.newSubscriptionNextCharge?.toISOString()??null,
        payment_method_id:ctx.paymentMethodId,auto_renew:ctx.shouldAutoRenew,tariff_id:ctx.tariffId,
        meta:{granted_by:'grant-access-for-order',granted_at:now,initial_order_id:ctx.orderId,
          recurring_amount:ctx.recurringAmount,recurring_currency:ctx.currency,recurring_snapshot:ctx.recurringSnapshot}}};
    }
  }
  const cleanup=ctx.staff||ctx.exactExisting||ctx.orderBasedOnly ? [] : expected.cleanup_subscriptions.map(r=>String(r.id));
  return buildPaidPrimaryPlan({window:{start:ctx.accessStart.toISOString(),end:ctx.accessEnd.toISOString(),rule:ctx.windowRule},
    entitlement:{mode:ent?'update':'insert',record:entRecord},subscription,disable_auto_renew_ids:cleanup,effects:[]});
}
