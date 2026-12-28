import { validateZg27InstallmentContract } from "../../supabase/functions/_shared/zg27-installments";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { InstallmentPayment } from "./useInstallments";
import { repaymentBalance } from "../../supabase/functions/_shared/installment-repayment-plan";
import { installmentFamilyBalance, installmentPaymentFamily, readInstallmentFamilyRows, type InstallmentLedgerOrder } from "../../supabase/functions/_shared/installment-payment-family";

/**
 * Единые data-hooks для вкладки «Рассрочки» контакта.
 * Каждый ключ соответствует ОДНОЙ форме данных.
 * Wrapper и дочерние компоненты потребляют один и тот же query result через props.
 */

export interface UiPlan {
  roundingEligible?: boolean;
  roundingWrittenOffMinor?: number;
  model?: string;
  dueBasis?: string;
  orderId: string;
  userId: string;
  orderNumber: string | null;
  productName: string;
  tariffName: string;
  currency: string;
  uiStatus: "pending" | "active" | "completed" | "review";
  totalCycles: number;
  paidCycles: number;
  perPayment: number;
  paidTotal: number;
  remainingTotal: number;
  effectiveTotal: number;
  nextChargeAt: string | null;
  createdAt: string;
}

// Supabase returns nested JSON/relationship fields that are not represented in
// the generated client type for this legacy query.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapOrderToPlan(order: any, familyOrders?: InstallmentLedgerOrder[]): UiPlan | null {
  if (order?.is_deleted) return null;
  const meta = order?.meta ?? {};
  const graph=order.installment_payments;
  let storedPlan;
  try { if (!meta.installment && !graph?.length && meta.zg27_mandate_state === 'setup_failed') storedPlan = validateZg27InstallmentContract(meta.zg27_installment, order.product_id, order.tariff_id); } catch { /* Invalid metadata is not a collectible agreement. */ }
  const canonical = (storedPlan && storedPlan.total_minor === Math.round(Number(order.final_price)*100) ? {model:'zg27_application_managed_v1',billing_cycles:storedPlan.amounts_minor.length,per_payment_byn:storedPlan.amounts_minor[0]/100,effective_total_byn:storedPlan.total_minor/100} : null) ?? meta.installment ?? (graph?.length ? {model:'schedule_backed_installment_v1',billing_cycles:graph.length,per_payment_byn:Number(graph[0].amount),effective_total_byn:Number(order.final_price)} : {});
  const progress = meta.installment_progress ?? null;
  let manualReview = meta.manual_review === true;
  const factualProgress = progress?.source === "repayment_factual_ledger";

  const totalCycles = Number(
    factualProgress ? progress?.billing_cycles : canonical.billing_cycles ?? progress?.billing_cycles ?? 0,
  );
  let paidCycles = Number(progress?.paid_billing_cycles ?? 0);
  const perPayment = Number(
    factualProgress ? progress?.per_payment_byn : canonical.per_payment_byn ?? progress?.per_payment_byn ?? 0,
  );
  const zg27=order.product_id==='e71c0dbb-baf2-4b6c-a950-bf0f728708af'&&!!meta.zg27_installment;
  const roundingWrittenOffMinor=Number(meta.installment_rounding_writeoff_minor||0);
  if(roundingWrittenOffMinor!==0&&(!zg27||roundingWrittenOffMinor!==1))manualReview=true;
  const effectiveTotal = Number(
    canonical.effective_total_byn ??
      progress?.effective_total_byn ??
      (perPayment && totalCycles ? perPayment * totalCycles : 0),
  )-roundingWrittenOffMinor/100;
  let paidTotal = Number.NaN;
  let remainingTotal = Number.NaN;
  const factualPaid = Number(order?.paid_amount ?? 0);
  let ledger = Array.isArray(order.payments_v2) ? order.payments_v2 : [];
  let lineageError = false;
  if (familyOrders) {
    try { ledger = installmentPaymentFamily(order, familyOrders).payments; }
    catch { lineageError = true; manualReview = true; paidCycles = Number.NaN; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hasLedgerPayment = ledger.some((p: any) => !p.is_deleted && ['succeeded', 'refunded', 'partially_refunded'].includes(p.status));

  if (hasLedgerPayment && !lineageError) {
    try {
      const balance = familyOrders
        ? installmentFamilyBalance(order, familyOrders, effectiveTotal)
        : repaymentBalance({ orderId: order.id, userId: order.user_id,
          currency: order.currency || 'BYN', total: effectiveTotal, payments: ledger });
      paidTotal = balance.paidMinor / 100;
      remainingTotal = balance.remainingMinor / 100;
      paidCycles = balance.paidCount;
    } catch {
      // Never display a stale cached balance as money available to collect.
      manualReview = true;
      paidCycles = Number.NaN;
    }
  } else if (factualPaid > 0 || paidCycles > 0) {
    manualReview = true;
    paidCycles = Number.NaN;
  }

  // Ссылка/график без первого успешного взноса — checkout-заготовка, а не
  // рассрочка клиента. Такие записи видны только в диагностике автоплатежей.
  if (!hasLedgerPayment && !lineageError && paidCycles <= 0 && factualPaid <= 0) return null;

  let nextChargeAt = !factualProgress && canonical.model === 'historical_manual_installment' && remainingTotal > 0
    ? canonical.second_due_at ?? null : progress?.next_charge_at ?? (Array.isArray(graph) ? graph.filter((x:any)=>['pending','failed'].includes(x.status)).sort((a:any,b:any)=>Date.parse(a.due_date)-Date.parse(b.due_date))[0]?.due_date : null) ?? null;
  if (Array.isArray(order.provider_subscriptions)) {
    type ProviderSchedule = { state: string; provider: string; order_id: string | null; user_id: string | null; next_charge_at?: string | null };
    const terminal = new Set(['canceled', 'cancelled', 'failed', 'expired', 'completed', 'terminated']);
    const supported = new Set(['active', 'trial', 'pending', 'redirecting', 'failed_attempt', 'past_due', 'unpaid', 'grace_period']);
    const providers = (order.provider_subscriptions as ProviderSchedule[]).filter(p => !terminal.has(p.state));
    if (providers.some(p => p.provider !== 'bepaid' || p.order_id !== order.id || p.user_id !== order.user_id)
        || providers.some(p => !supported.has(p.state)) || providers.length > 1) {
      manualReview = true;
      nextChargeAt = null;
    } else {
      const value = providers[0]?.next_charge_at;
      if (canonical.model !== 'historical_manual_installment' && providers.length) nextChargeAt = typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
    }
  }
  // Verified receipts remain visible during review. Disputed agreement terms
  // are not a quoted amount available to collect.
  if (manualReview) remainingTotal = Number.NaN;

  let uiStatus: UiPlan["uiStatus"] = "pending";
  if (manualReview) uiStatus = "review";
  else if (remainingTotal === 0) uiStatus = "completed";
  else if (paidTotal > 0) uiStatus = "active";

  return {
    roundingEligible: zg27 && roundingWrittenOffMinor===0,
    roundingWrittenOffMinor,
    model: canonical.model,
    dueBasis: canonical.due_basis,
    orderId: order.id,
    userId: order.user_id,
    orderNumber: order.order_number ?? null,
    productName: order?.products_v2?.name ?? "Продукт",
    tariffName: order?.tariffs?.name ?? "Тариф",
    currency: order.currency || "BYN",
    uiStatus,
    totalCycles,
    paidCycles,
    perPayment,
    paidTotal,
    remainingTotal,
    effectiveTotal,
    nextChargeAt,
    createdAt: order.created_at,
  };
}

export function useContactInternalInstallments(
  profileId?: string | null,
  userId?: string | null,
) {
  return useQuery({
    queryKey: ["contact-internal-installments", profileId ?? null, userId ?? null],
    enabled: Boolean(profileId || userId),
    queryFn: async (): Promise<UiPlan[]> => {
      const orFilters: string[] = [];
      if (profileId) orFilters.push(`profile_id.eq.${profileId}`);
      if (userId) orFilters.push(`user_id.eq.${userId}`);
      if (orFilters.length === 0) return [];

      const columns = `id, user_id, profile_id, order_number, currency, created_at, paid_amount, final_price, meta, product_id, tariff_id, is_deleted, bepaid_subscription_id,
        installment_payments (id,status,amount,payment_number,due_date), payments_v2 (id, order_id, user_id, currency, provider, provider_payment_id, status, amount, refunded_amount, is_deleted, transaction_type),
        provider_subscriptions!provider_subscriptions_order_id_fkey (id, order_id, user_id, provider, provider_subscription_id, state, next_charge_at),
        products_v2:product_id ( name ), tariffs:tariff_id ( name )`;
      // Dynamic OR construction requires the PostgREST builder's evolving generic type.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let query: any = supabase
        .from("orders_v2")
        .select(columns)
        .order("created_at", { ascending: false });

      if (orFilters.length === 1) {
        const [col, , val] = orFilters[0].split(".");
        query = query.eq(col, val);
      } else {
        query = query.or(orFilters.join(","));
      }

      const { data, error } = await query;
      if (error) throw error;

      const rows = (data ?? []) as InstallmentLedgerOrder[];
      const filtered = rows.filter(row => {
        if (row.is_deleted) return false;
        const model = (row?.meta?.installment as Record<string, unknown> | undefined)?.model;
        const progressModel = (row?.meta?.installment_progress as Record<string, unknown> | undefined)?.model;
        return (
          (row?.meta?.zg27_installment && row?.meta?.zg27_mandate_state === "setup_failed") || (Array.isArray((row as any).installment_payments) && (row as any).installment_payments.length>1) || model === "historical_manual_installment" ||
          model === "bepaid_finite_subscription" ||
          progressModel === "bepaid_finite_subscription"
        );
      });

      const plans = await Promise.all(filtered.map(async order => {
        const familyRows = await readInstallmentFamilyRows(order, async parents => {
          const { data: children, error: childrenError } = await supabase.from('orders_v2')
            .select(columns).in('meta->>parent_order_id', parents).limit(1001);
          if (childrenError) throw childrenError;
          if (!children) throw new Error('installment_family_incomplete');
          return children as unknown as InstallmentLedgerOrder[];
        });
        return mapOrderToPlan(order, familyRows);
      }));
      return plans
        .filter((p: UiPlan | null): p is UiPlan => p !== null);
    },
  });
}

export type LegacyInstallmentRow = InstallmentPayment & {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  subscriptions_v2?: any;
};

export function useContactLegacyInstallments(userId?: string | null) {
  return useQuery({
    queryKey: ["user-all-installments", userId ?? null],
    enabled: !!userId,
    queryFn: async (): Promise<LegacyInstallmentRow[]> => {
      const { data, error } = await supabase
        .from("installment_payments")
        .select(
          `
          *,
          subscriptions_v2 (
            id, status,
            products_v2 ( id, name ),
            tariffs ( id, name )
          )
        `,
        )
        .eq("user_id", userId as string)
        .order("due_date", { ascending: true });
      if (error) throw error;
      const rows = (data ?? []) as unknown as LegacyInstallmentRow[];
      const realSubscriptionIds = new Set(
        rows
          .filter((row) => row.status === "succeeded")
          .map((row) => row.subscription_id),
      );
      return rows.filter((row) => realSubscriptionIds.has(row.subscription_id));
    },
  });
}
