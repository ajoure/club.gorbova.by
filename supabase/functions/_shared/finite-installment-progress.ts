function positiveNumber(...values: unknown[]): number {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function nonNegativeNumber(...values: unknown[]): number {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function validIso(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== "string" || !value) continue;
    if (Number.isFinite(Date.parse(value))) return value;
  }
  return null;
}

export function isFiniteInstallmentModel(ps: any, subV2: any): boolean {
  const providerMeta = ps?.meta ?? {};
  const subMeta = subV2?.meta ?? {};
  const installmentMeta = subMeta?.installment ?? providerMeta?.installment ?? {};
  const count = positiveNumber(
    subMeta?.installment_count,
    subMeta?.billing_cycles,
    providerMeta?.installment_count,
    providerMeta?.billing_cycles,
    installmentMeta?.selected_installment_months,
    installmentMeta?.billing_cycles,
    installmentMeta?.installment_count,
  );

  return subMeta?.model === "bepaid_finite_subscription"
    || providerMeta?.model === "bepaid_finite_subscription"
    || installmentMeta?.as_finite_subscription === true
    || count >= 2;
}

/**
 * Some historical internal installments are canonical in subscriptions_v2 but
 * have no active provider_subscriptions row. Keep them in the reminder runner
 * without duplicating provider-managed installments.
 */
export function buildLocalFiniteCandidateRows(
  providerRows: any[],
  subscriptionRows: any[],
): any[] {
  const providerManagedSubscriptionIds = new Set(
    (providerRows ?? [])
      .map((row) => row?.subscription_v2_id)
      .filter((value): value is string => typeof value === "string" && value.length > 0),
  );

  return (subscriptionRows ?? [])
    .filter((sub) => (
      typeof sub?.id === "string"
      && typeof sub?.user_id === "string"
      && !providerManagedSubscriptionIds.has(sub.id)
      && isFiniteInstallmentModel(null, sub)
    ))
    .map((sub) => {
      const order = Array.isArray(sub?.orders_v2) ? sub.orders_v2[0] : sub?.orders_v2;
      const subMeta = sub?.meta ?? {};
      const progress = order?.meta?.installment_progress ?? subMeta?.installment_progress ?? {};
      const perPaymentAmount = positiveNumber(
        progress?.per_payment_byn,
        progress?.per_payment_amount,
        subMeta?.installment_per_payment_amount_byn,
        subMeta?.recurring_amount,
      );

      return {
        id: `local:${sub.id}`,
        user_id: sub.user_id,
        subscription_v2_id: sub.id,
        state: sub.status ?? "active",
        next_charge_at: sub.next_charge_at ?? progress?.next_charge_at ?? null,
        amount_cents: perPaymentAmount > 0 ? Math.round(perPaymentAmount * 100) : 0,
        currency: String(order?.currency ?? subMeta?.recurring_currency ?? "BYN"),
        meta: {
          ...subMeta,
          reminder_candidate_source: "subscriptions_v2",
        },
        subscriptions_v2: sub,
      };
    });
}

/**
 * Provider-managed finite installments intentionally do not materialize rows in
 * installment_payments. Reconstruct the next scheduled payment from the
 * canonical snapshots written to subscriptions_v2/orders_v2/provider metadata.
 */
export function buildVirtualInstallmentPayment(ps: any, subV2: any): any | null {
  const subMeta = subV2?.meta ?? {};
  const subInstallment = subMeta?.installment ?? {};
  const order = Array.isArray(subV2?.orders_v2) ? subV2.orders_v2[0] : subV2?.orders_v2;
  const orderMeta = order?.meta ?? {};
  const orderInstallment = orderMeta?.installment ?? {};
  const progress = orderMeta?.installment_progress ?? subMeta?.installment_progress ?? {};
  const providerMeta = ps?.meta ?? {};
  const providerInstallment = providerMeta?.installment ?? {};

  const totalPayments = positiveNumber(
    progress?.billing_cycles,
    progress?.total_payments,
    subMeta?.billing_cycles,
    subMeta?.installment_count,
    subInstallment?.billing_cycles,
    subInstallment?.installment_count,
    subInstallment?.selected_installment_months,
    orderInstallment?.billing_cycles,
    orderInstallment?.installment_count,
    providerMeta?.billing_cycles,
    providerMeta?.installment_count,
    providerInstallment?.billing_cycles,
  );
  if (totalPayments < 2) return null;

  const paidPayments = Math.min(
    totalPayments,
    nonNegativeNumber(
      progress?.paid_billing_cycles,
      progress?.paid_payments,
      subMeta?.paid_billing_cycles,
      providerMeta?.paid_billing_cycles,
      providerMeta?.retry_observability?.successful_attempts,
      subMeta?.retry_observability?.successful_attempts,
    ),
  );
  if (
    paidPayments >= totalPayments
    || progress?.status === "completed"
    || subMeta?.installment_status === "completed"
  ) return null;

  const dueDate = validIso(
    progress?.next_charge_at,
    subMeta?.installment_progress?.next_charge_at,
    subV2?.next_charge_at,
    ps?.next_charge_at,
  );
  if (!dueDate) return null;

  const amount = positiveNumber(
    progress?.per_payment_byn,
    progress?.per_payment_amount,
    subMeta?.installment_per_payment_amount_byn,
    subInstallment?.per_payment_byn,
    subInstallment?.per_payment_amount,
    orderInstallment?.per_payment_byn,
    orderInstallment?.per_payment_amount,
    Number(ps?.amount_cents ?? 0) / 100,
  );
  const currency = String(
    progress?.currency
    ?? order?.currency
    ?? ps?.currency
    ?? "BYN",
  );
  const paymentNumber = paidPayments + 1;
  const dueDateKey = dueDate.slice(0, 10);

  return {
    id: `virtual:${subV2.id}:${paymentNumber}:${dueDateKey}`,
    payment_number: paymentNumber,
    total_payments: totalPayments,
    amount,
    currency,
    due_date: dueDate,
    virtual: true,
  };
}

/** Existing finite-plan audit only; never creates a payment, debt row or grant. */
export async function recordFiniteInstallmentRounding(db: any, input: {
  orderId: string; productId: string; block: Record<string, any>;
  paidMinor: number; paidCount: number; paymentUid: string;
}): Promise<void> {
  const b = input.block;
  if (input.productId !== 'e71c0dbb-baf2-4b6c-a950-bf0f728708af' || b.rounding_mode !== 'floor_to_kopeck') return;
  const cycles = Number(b.billing_cycles), per = Math.round(Number(b.per_payment_byn) * 100);
  const effective = Math.round(Number(b.effective_total_byn) * 100);
  const concession = -Math.round(Number(b.rounding_delta_byn) * 100);
  if (b.model !== 'bepaid_finite_subscription' || !Number.isInteger(cycles) || cycles < 2 || cycles > 3
    || !Number.isSafeInteger(per) || per < 100 || effective !== per * cycles
    || !Number.isSafeInteger(concession) || concession < 0 || concession >= cycles) throw Error('finite_rounding_contract_invalid');
  if (!concession || input.paidMinor !== effective || input.paidCount !== cycles) return;
  if (!input.paymentUid) throw Error('finite_rounding_uid_required');
  // Stable primary key makes concurrent/replayed final receipts one audit fact.
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`finite-rounding:${input.orderId}`)));
  hash[6]=(hash[6]&15)|80; hash[8]=(hash[8]&63)|128;
  const hex=[...hash.slice(0,16)].map(x=>x.toString(16).padStart(2,'0')).join('');
  const id=`${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  const {error}=await db.from('audit_logs').upsert({id,actor_type:'system',actor_label:'bepaid-webhook',
    action:'installment.rounding_written_off',meta:{original_order_id:input.orderId,
      model:'bepaid_finite_subscription',requested_minor:effective+concession,paid_minor:input.paidMinor,
      rounding_minor:concession,billing_cycles:cycles,last_provider_payment_uid:input.paymentUid,
      decision:'q13a89e',source:'finite_plan_rounding'}}, {onConflict:'id',ignoreDuplicates:true});
  if(error) throw Error('finite_rounding_audit_failed');
}
