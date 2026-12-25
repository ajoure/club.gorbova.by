import { calculateInstallmentPlan } from './calculate-installment-plan.ts';
import { checkZg27NewSale, ZG27_ACCESS_END_EXCLUSIVE, ZG27_PRODUCT_ID, ZG27_TIERS, type Zg27Category } from './zg27-policy.ts';

type Db = { from: (name: string) => any; rpc: (name: string, args: Record<string, unknown>) => PromiseLike<any>; auth?: { getUser: (token: string) => Promise<any> } };
export class Zg27CheckoutError extends Error {
  code: string;
  status: number;
  pageSlug?: string;
  constructor(code: string, status = 403, pageSlug?: string) {
    super(code); this.name = 'Zg27CheckoutError'; this.code = code; this.status = status; this.pageSlug = pageSlug;
  }
}

/** Public ZG27 new-sale callers must verify the recipient, not accept a supplied email/UUID as login. */
export async function requireZg27Recipient(req: Request, db: Db, recipientUserId: string | null | undefined): Promise<void> {
  const header = req.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(header);
  if (!match || !recipientUserId || !db.auth) throw new Zg27CheckoutError('zg27_login_required', 401);
  const { data, error } = await db.auth.getUser(match[1]);
  if (error || !data?.user?.id) throw new Zg27CheckoutError('zg27_login_required', 401);
  if (data.user.id !== recipientUserId) throw new Zg27CheckoutError('zg27_recipient_mismatch', 403);
}

/** Invoice service dates describe the approved access cap, never a training start. */
export type Zg27InvoiceAccessContext = {
  policy_version: 'zg27-v1';
  access_end_exclusive: string;
  service_period_from: null;
  service_period_to: string;
};

export function zg27InvoiceDocumentPeriod(raw: unknown): Zg27InvoiceAccessContext {
  const context = raw as Partial<Zg27InvoiceAccessContext> | null;
  // The last included Minsk calendar day precedes the exclusive midnight.
  const lastDay = new Date(Date.parse(ZG27_ACCESS_END_EXCLUSIVE) + 3 * 3600000 - 1).toISOString().slice(0, 10);
  if (!context || context.policy_version !== 'zg27-v1'
    || context.access_end_exclusive !== ZG27_ACCESS_END_EXCLUSIVE
    || context.service_period_from !== null || context.service_period_to !== lastDay) {
    throw new Zg27CheckoutError('zg27_invoice_access_context_invalid');
  }
  return { policy_version: 'zg27-v1', access_end_exclusive: ZG27_ACCESS_END_EXCLUSIVE,
    service_period_from: null, service_period_to: lastDay };
}

export type Zg27CheckoutQuote = { applicable: false } | {
  applicable: true; category: 'first' | 'repeat'; totalMinor: number; amounts: number[];
  accessEndExclusive: string; pageSlug: string; policyVersion: 'zg27-v1';
  invoiceAccess?: Zg27InvoiceAccessContext;
};

/** Additional server gate for NEW sales. Existing verified debt repayment uses its own owned-row resolver. */
export async function assertZg27Checkout(input: {
  db: Db; userId: string | null | undefined; productId: string; tariffId: string | null | undefined;
  offerId: string | null | undefined; amountMinor?: number; amountKind?: 'total' | 'first_payment';
  currency?: string; installmentCount?: number; pageSlug?: string; now?: Date;
  /** Trusted admin-invoice caller only; never forwarded from a public request. */
  allowAdminInvoice?: boolean;
  /** Trusted self-service invoice callers only (the recipient is the authenticated buyer). */
  allowSelfInvoice?: boolean;
  /**
   * Trusted staff callers only (admin payment link / admin invoice after
   * server-side permission checks): the administrator sets any amount, as for
   * other products. Public and self-service paths never pass this flag and
   * keep the canonical price/eligibility gate. (Sergey 09.12.2026)
   */
  adminAmountOverride?: boolean;
  /** Internal caller only: reloaded server-side; never a boolean from a public body. */
  serverPaymentLinkId?: string;
}): Promise<Zg27CheckoutQuote> {
  const { db } = input;
  const knownTariff = [ZG27_TIERS.first.tariffId, ZG27_TIERS.repeat.tariffId].includes(input.tariffId as any);
  if (!input.offerId) {
    if (input.productId === ZG27_PRODUCT_ID || knownTariff) throw new Zg27CheckoutError('zg27_offer_required');
    return { applicable: false };
  }
  const { data: offer, error: offerError } = await db.from('tariff_offers')
    .select('id,tariff_id,amount,is_active,offer_type,payment_method,installment_count,tariffs!inner(id,product_id,is_active,products_v2!inner(id,is_active,status))')
    .eq('id', input.offerId).maybeSingle();
  if (offerError) throw new Zg27CheckoutError('offer_eligibility_unavailable', 503);
  const tariff = offer?.tariffs && !Array.isArray(offer.tariffs) ? offer.tariffs : null;
  const applicable = input.productId === ZG27_PRODUCT_ID || knownTariff || tariff?.product_id === ZG27_PRODUCT_ID;
  if (!applicable) return { applicable: false };
  if (!offer || !tariff || offer.id !== input.offerId || tariff.id !== offer.tariff_id) throw new Zg27CheckoutError('zg27_offer_invalid');
  if (tariff.is_active !== true || tariff.products_v2?.id !== tariff.product_id
    || tariff.products_v2?.is_active !== true || tariff.products_v2?.status !== 'active') throw new Zg27CheckoutError('zg27_offer_inactive');
  if (!input.userId) throw new Zg27CheckoutError('zg27_login_required', 401);
  if (input.serverPaymentLinkId && offer.offer_type === 'invoice') throw new Zg27CheckoutError('zg27_invoice_unavailable',409);
  if (input.serverPaymentLinkId) {
    const linked = await persistedLinkQuote(input, offer);
    if (linked) return linked; // legacy hosted links retain their original contract below
  }
  if (input.adminAmountOverride === true) return adminOverrideQuote(input, offer);
  const { data: eligibility, error } = await db.rpc('zg27_purchase_eligibility_v1', {
    p_user_id: input.userId, p_product_id: ZG27_PRODUCT_ID,
  });
  if (error || !eligibility || eligibility.policy_version !== 'zg27-v1'
    || !['first','repeat','not_eligible'].includes(eligibility.category)
    || eligibility.eligible !== (eligibility.category === 'first' || eligibility.category === 'repeat')) {
    throw new Zg27CheckoutError('zg27_eligibility_unavailable', 503);
  }
  if (!eligibility.eligible) throw new Zg27CheckoutError('zg27_not_eligible');
  const isInvoice = offer.offer_type === 'invoice';
  if (isInvoice && input.allowAdminInvoice !== true && input.allowSelfInvoice !== true) throw new Zg27CheckoutError('zg27_invoice_unavailable', 409);
  // Generic invoices use bank_transfer, not full_payment. Only the approved
  // single full-price invoice is admitted; invoice installments remain closed.
  if (isInvoice && (offer.payment_method !== 'bank_transfer' || offer.installment_count !== 1)) {
    throw new Zg27CheckoutError('zg27_invoice_full_payment_required');
  }
  const isInstallment = offer.payment_method === 'internal_installment';
  const count = isInstallment ? Number(offer.installment_count) : 1;
  if (!isInvoice && !isInstallment && offer.payment_method !== 'full_payment') throw new Zg27CheckoutError('zg27_payment_method_unsupported');
  if (input.installmentCount !== undefined && input.installmentCount !== count) throw new Zg27CheckoutError('zg27_installment_count_mismatch');
  const check = checkZg27NewSale({ productId: input.productId, tariffId: input.tariffId ?? null,
    offerProductId: tariff.product_id, offerTariffId: offer.tariff_id, offerActive: offer.is_active === true,
    offerAmount: Number(offer.amount), installmentCount: count, currency: input.currency ?? 'BYN',
    category: eligibility.category as Zg27Category, now: input.now ?? new Date() });
  if (check.applicable === false) throw new Zg27CheckoutError('zg27_offer_invalid');
  if (check.allowed === false) throw new Zg27CheckoutError(check.reason, 403, check.page);
  const pageSlug = ZG27_TIERS[check.tier].page;
  if (input.pageSlug !== undefined && input.pageSlug !== pageSlug) throw new Zg27CheckoutError('zg27_wrong_page', 403, pageSlug);
  const expectedAmount = input.amountKind === 'first_payment' ? Math.round(check.amounts[0] * 100) : check.totalMinor;
  if (input.amountMinor !== undefined && (!Number.isSafeInteger(input.amountMinor) || input.amountMinor !== expectedAmount)) {
    throw new Zg27CheckoutError('zg27_checkout_amount_mismatch');
  }
  return { applicable: true, category: check.tier, totalMinor: check.totalMinor, amounts: check.amounts,
    accessEndExclusive: check.accessEndExclusive, pageSlug, policyVersion: 'zg27-v1',
    ...(isInvoice ? { invoiceAccess: zg27InvoiceDocumentPeriod({ policy_version: 'zg27-v1',
      access_end_exclusive: check.accessEndExclusive, service_period_from: null,
      service_period_to: new Date(Date.parse(check.accessEndExclusive) + 3 * 3600000 - 1).toISOString().slice(0, 10) }) } : {}) };
}

/**
 * Staff-issued ZG27 sale with an administrator-chosen amount. The offer must
 * still be an active ZG27 offer; the participation tier follows the offer's
 * tariff. Price, eligibility and page checks are intentionally skipped.
 */
function adminOverrideQuote(input: {
  tariffId: string | null | undefined; amountMinor?: number; currency?: string;
  installmentCount?: number; now?: Date; allowAdminInvoice?: boolean;
}, offer: { tariff_id: string; is_active: boolean; offer_type?: string; payment_method?: string; installment_count?: number | null }): Zg27CheckoutQuote {
  const tier = offer.tariff_id === ZG27_TIERS.first.tariffId ? 'first'
    : offer.tariff_id === ZG27_TIERS.repeat.tariffId ? 'repeat' : null;
  if (!tier || offer.is_active !== true || (input.tariffId != null && input.tariffId !== offer.tariff_id)) {
    throw new Zg27CheckoutError('zg27_offer_invalid');
  }
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime()) || now.getTime() >= Date.parse(ZG27_ACCESS_END_EXCLUSIVE)) throw new Zg27CheckoutError('zg27_sale_closed');
  if ((input.currency ?? 'BYN') !== 'BYN') throw new Zg27CheckoutError('zg27_price_mismatch');
  const totalMinor = input.amountMinor;
  if (totalMinor === undefined || !Number.isSafeInteger(totalMinor) || totalMinor < 100) {
    throw new Zg27CheckoutError('zg27_checkout_amount_mismatch');
  }
  const isInvoice = offer.offer_type === 'invoice';
  if (isInvoice && input.allowAdminInvoice !== true) throw new Zg27CheckoutError('zg27_invoice_unavailable', 409);
  if (isInvoice && (offer.payment_method !== 'bank_transfer' || offer.installment_count !== 1)) {
    throw new Zg27CheckoutError('zg27_invoice_full_payment_required');
  }
  const isInstallment = offer.payment_method === 'internal_installment';
  const count = isInstallment ? Number(offer.installment_count) : 1;
  if (!isInvoice && !isInstallment && offer.payment_method !== 'full_payment') throw new Zg27CheckoutError('zg27_payment_method_unsupported');
  if (!Number.isInteger(count) || count < 1 || count > 3) throw new Zg27CheckoutError('zg27_installment_count_invalid');
  if (input.installmentCount !== undefined && input.installmentCount !== count) throw new Zg27CheckoutError('zg27_installment_count_mismatch');
  const regular = Math.round(totalMinor / count);
  const amounts = Array.from({ length: count }, (_, i) => (i === count - 1 ? totalMinor - regular * (count - 1) : regular) / 100);
  const lastDay = new Date(Date.parse(ZG27_ACCESS_END_EXCLUSIVE) + 3 * 3600000 - 1).toISOString().slice(0, 10);
  return { applicable: true, category: tier, totalMinor, amounts, accessEndExclusive: ZG27_ACCESS_END_EXCLUSIVE,
    pageSlug: ZG27_TIERS[tier].page, policyVersion: 'zg27-v1',
    ...(isInvoice ? { invoiceAccess: zg27InvoiceDocumentPeriod({ policy_version: 'zg27-v1',
      access_end_exclusive: ZG27_ACCESS_END_EXCLUSIVE, service_period_from: null, service_period_to: lastDay }) } : {}) };
}

/** The persisted link supplies the staff amount; all derived fields are recalculated. */
async function persistedLinkQuote(input: Parameters<typeof assertZg27Checkout>[0], offer: any): Promise<Zg27CheckoutQuote | null> {
  const {data: link, error} = await input.db.from('payment_links')
    .select('id,user_id,created_by,product_id,tariff_id,offer_id,amount,currency,payment_type,status,expires_at,meta')
    .eq('id', input.serverPaymentLinkId).maybeSingle();
  if (error || !link || link.status !== 'active' || link.product_id !== input.productId
    || link.tariff_id !== input.tariffId || link.offer_id !== input.offerId || link.currency !== 'BYN'
    || input.currency !== 'BYN' || link.amount !== input.amountMinor
    || (link.user_id && link.user_id !== input.userId)
    || (link.expires_at && Date.parse(link.expires_at) <= (input.now ?? new Date()).getTime())) {
    throw new Zg27CheckoutError('zg27_link_identity_mismatch');
  }
  if (link.meta?.zg27_installment) return null;
  await assertZg27NewLinkHasNoDebt(input.db, input.userId);
  let staff = false;
  if (link.created_by && link.user_id) {
    const role = await input.db.rpc('has_admin_section_access', {
      _user_id: link.created_by, _section_code: 'payments', _min_level: 'edit',
    });
    if (role.error) throw new Zg27CheckoutError('zg27_link_authority_unavailable', 503);
    staff = role.data === true;
  }
  const block = link.meta?.installment;
  const finite = link.payment_type === 'subscription' && block?.model === 'bepaid_finite_subscription'
    && block?.provider === 'bepaid' && block?.infinite === false && block?.as_finite_subscription === true;
  const totalMinor = finite ? Math.round(Number(block.requested_total_byn) * 100) : Number(link.amount);
  const count = finite ? Number(block.selected_installment_months) : 1;
  if (!Number.isSafeInteger(totalMinor) || totalMinor < 100 || !Number.isInteger(count) || count < 1 || count > 3
    || (!finite && link.payment_type !== 'one_time') || (finite && offer.payment_method !== 'internal_installment')) {
    throw new Zg27CheckoutError('zg27_offer_plan_mismatch');
  }
  // Re-run the existing gate without link resolution. Only a proven payments editor
  // can override amount/category; buyers must still match the live canonical offer.
  const base = await assertZg27Checkout({...input, serverPaymentLinkId: undefined,
    amountMinor: totalMinor, amountKind: 'total', installmentCount: staff ? undefined : count,
    adminAmountOverride: staff});
  if (!base.applicable) throw new Zg27CheckoutError('zg27_offer_invalid');
  if (finite) {
    const plan = calculateInstallmentPlan({total_amount_kopecks: totalMinor, selected_cycles: count, rounding_policy: 'floor_to_kopeck'});
    if (Number(link.amount) !== plan.per_payment_kopecks
      || ['per_payment_byn','per_payment_amount','per_payment_amount_byn'].some(k => Math.round(Number(block[k])*100) !== plan.per_payment_kopecks)
      || Math.round(Number(block.total_amount)*100) !== totalMinor
      || Math.round(Number(block.total_installment_amount)*100) !== plan.effective_total_kopecks
      || Number(block.billing_cycles) !== count
      || block.rounding_mode !== plan.rounding_mode
      || Math.round(Number(block.effective_total_byn) * 100) !== plan.effective_total_kopecks
      || Math.round(Number(block.rounding_delta_byn) * 100) !== plan.rounding_delta_kopecks
      || Number(block.interval_days) !== 30 || Number(block.first_payment_delay_days) !== 0) {
      throw new Zg27CheckoutError('zg27_checkout_amount_mismatch');
    }
    return {...base, totalMinor, amounts: Array(count).fill(plan.per_payment_kopecks / 100)};
  }
  return {...base, totalMinor, amounts: [totalMinor / 100]};
}

/** A new sale cannot impersonate repayment while an old agreement still owns debt. */
export async function assertZg27NewLinkHasNoDebt(db: Db, userId: string | null | undefined): Promise<void> {
  if(!userId) return; // Unbound links are checked against the authenticated recipient at checkout.
  const partial=await db.from('orders_v2').select('id').eq('user_id',userId).eq('product_id',ZG27_PRODUCT_ID)
    .eq('is_deleted',false).eq('status','partial').limit(1).maybeSingle();
  if(partial.error) throw new Zg27CheckoutError('zg27_debt_check_unavailable',503);
  if(partial.data) throw new Zg27CheckoutError('zg27_existing_debt_requires_owned_link',409);
  for(const [table,column,states] of [
    ['installment_payments','status',['pending','failed','processing']],
    ['zg27_charge_claims','state',['reserved','dispatched','unknown']],
  ] as const) {
    const result=await db.from(table).select('id,orders_v2!inner(user_id,product_id,is_deleted)')
      .eq('orders_v2.user_id',userId).eq('orders_v2.product_id',ZG27_PRODUCT_ID).eq('orders_v2.is_deleted',false)
      .in(column,[...states]).limit(1).maybeSingle();
    if(result.error) throw new Zg27CheckoutError('zg27_debt_check_unavailable',503);
    if(result.data) throw new Zg27CheckoutError('zg27_existing_debt_requires_owned_link',409);
  }
}
