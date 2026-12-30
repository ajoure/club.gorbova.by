import { PendingInstallmentCards, type PendingInstallmentCard } from "@/components/purchases/PendingInstallmentCards";
import { installmentCardNotice, unknownCardNotice } from "@/lib/cardRemovalPolicy";
import { SubscriptionSelfServiceControls } from "@/components/purchases/SubscriptionSelfServiceControls";
import { CB2_PRODUCT_ID } from "@/lib/cb2Access";
import { EffectiveProductAccessNote } from "@/components/purchases/EffectiveProductAccessNote";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { CreditCard, ShoppingBag, History, ClipboardList, FileText, MessageCircle, BookOpen, Clock3, LockKeyhole } from "lucide-react";
import { Button } from "@/components/ui/button";
import { OrderDocuments } from "@/components/purchases/OrderDocuments";
import { format } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";
import { ru } from "date-fns/locale";
import { toast } from "sonner";
import { generateOrderReceipt, generateSubscriptionReceipt } from "@/utils/receiptGenerator";
import { normalizeEdgeFunctionError } from "@/utils/normalizeEdgeFunctionError";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { SubscriptionListItem } from "@/components/purchases/SubscriptionListItem";
import { SubscriptionDetailSheet } from "@/components/purchases/SubscriptionDetailSheet";
import { OrderListItem } from "@/components/purchases/OrderListItem";
import { PreregistrationListItem } from "@/components/purchases/PreregistrationListItem";
import { SiteRequestListItem } from "@/components/purchases/SiteRequestListItem";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useTelegramLinkStatus } from "@/hooks/useTelegramLink";
import { latestSubscriptionPayment } from "@/lib/documents/latestSubscriptionPayment";

interface OrderV2 {
  id: string;
  user_id: string;
  product_id: string | null;
  tariff_id: string | null;
  bepaid_subscription_id: string | null;
  order_number: string;
  final_price: number;
  currency: string;
  status: string;
  is_trial: boolean;
  trial_end_at: string | null;
  customer_email: string | null;
  created_at: string;
  meta: Record<string, any> | null;
  purchase_snapshot: Record<string, any> | null;
  products_v2: {
    name: string;
    code: string;
  } | null;
  tariffs: {
    name: string;
    code: string;
  } | null;
  payments_v2: Array<{
    id: string;
    amount: number;
    paid_at: string | null;
    meta: Record<string, any> | null;
    status: string;
    provider: string | null;
    provider_payment_id: string | null;
    card_brand: string | null;
    card_last4: string | null;
    receipt_url: string | null;
    provider_response: {
      transaction?: {
        receipt_url?: string;
      };
    } | null;
  }>;
}

interface SubscriptionV2 {
  id: string;
  user_id: string;
  product_id: string;
  tariff_id: string | null;
  meta: Record<string, any> | null;
  status: string;
  is_trial: boolean;
  access_start_at: string;
  access_end_at: string | null;
  trial_end_at: string | null;
  cancel_at: string | null;
  canceled_at: string | null;
  next_charge_at: string | null;
  created_at: string;
  order_id: string | null;
  products_v2: {
    id: string;
    name: string;
    code: string;
  } | null;
  tariffs: {
    id: string;
    name: string;
    code: string;
  } | null;
  payment_methods: {
    brand: string | null;
    last4: string | null;
  } | null;
  orders_v2: {
    id: string;
    order_number: string;
    final_price: number;
    currency: string;
    created_at: string;
    payments_v2: Array<{
      id: string;
      status: string;
      provider: string | null;
      provider_payment_id: string | null;
      card_brand: string | null;
      card_last4: string | null;
      receipt_url: string | null;
      provider_response: {
        transaction?: {
          receipt_url?: string;
        };
      } | null;
    }>;
  } | null;
}

interface CoursePreregistration {
  id: string;
  product_code: string;
  tariff_name: string | null;
  status: string;
  created_at: string;
  notes: string | null;
}

interface Entitlement {
  id: string;
  product_id: string | null;
  product_code: string | null;
  status: string;
  expires_at: string | null;
  products_v2: {
    id: string;
    name: string;
    code: string;
    is_active: boolean;
  } | null;
}

interface ScheduledProductAccess {
  id: string;
  status: "scheduled" | "activating" | "failed";
  access_delivery_mode: "fixed_date" | "manual";
  opens_at: string | null;
  purchase_confirmed_at: string | null;
  products_v2: { name: string; code: string } | null;
  tariffs: { name: string; code: string } | null;
}

export default function Purchases() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [subscriptionToCancel, setSubscriptionToCancel] = useState<SubscriptionV2 | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [selectedSubscription, setSelectedSubscription] = useState<SubscriptionV2 | null>(null);
  const [detailSheetOpen, setDetailSheetOpen] = useState(false);
  const [documentsOrderId, setDocumentsOrderId] = useState<string | null>(null);
  
  // Check Telegram link status
  const { data: telegramStatus } = useTelegramLinkStatus();
  const isTelegramLinked = telegramStatus?.status === 'active';

  const pendingInstallments = useQuery({
    queryKey:['pending-installment-purchases',user?.id],enabled:Boolean(user),staleTime:0,
    queryFn:async()=>{
      const {data,error}=await supabase.functions.invoke('subscription-self-service-policy',{body:{action:'pending-installments'}});
      if(error || !Array.isArray(data?.items)) throw new Error('pending_installments_unavailable');
      return data.items as PendingInstallmentCard[];
    },
  });

  // Fetch orders from orders_v2
  const { data: orders, isLoading: ordersLoading, isError: ordersError } = useQuery({
    queryKey: ["user-orders-v2", user?.id],
    queryFn: async () => {
      if (!user) return [];
      const { data, error } = await supabase
        .from("orders_v2")
        .select(`
          id, user_id, product_id, bepaid_subscription_id, order_number, final_price, currency, status, is_trial, trial_end_at,
          customer_email, created_at, meta, purchase_snapshot,
          offer_id, tariff_id, payer_type,
          products_v2(name, code),
          tariffs(name, code),
          payments_v2(id, amount, paid_at, status, provider, provider_payment_id, card_brand, card_last4, receipt_url, provider_response, meta)
        `)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });
      
      if (error) throw error;
      return data as OrderV2[];
    },
    enabled: !!user,
  });

  // Fetch subscriptions from subscriptions_v2
  const { data: subscriptions, isLoading: subscriptionsLoading, isError: subscriptionsError } = useQuery({
    queryKey: ["user-subscriptions-v2", user?.id],
    queryFn: async () => {
      if (!user) return [];
      const { data, error } = await supabase
        .from("subscriptions_v2")
        .select(`
          id, user_id, product_id, tariff_id, meta, status, is_trial, access_start_at, access_end_at, trial_end_at, cancel_at, canceled_at, next_charge_at, created_at, order_id,
          products_v2(id, name, code),
          tariffs(id, name, code),
          payment_methods(brand, last4),
          orders_v2!subscriptions_v2_order_id_fkey(
            id, order_number, final_price, currency, created_at,
            offer_id, tariff_id, payer_type, status, meta,
            payments_v2(id, status, provider, provider_payment_id, card_brand, card_last4, receipt_url, provider_response, meta)
          )
        `)
        .eq("user_id", user.id)
        .order("access_end_at", { ascending: false });
      
      if (error) throw error;
      return data as SubscriptionV2[];
    },
    enabled: !!user,
  });

  // A paid entitlement remains a valid visible access even when the technical
  // subscription row is missing, stale, or already scheduled for cancellation.
  // This is the same canonical access record used by content gates/admin CRM.
  const { data: entitlements, isLoading: entitlementsLoading } = useQuery({
    queryKey: ["user-purchase-entitlements", user?.id],
    queryFn: async () => {
      if (!user) return [];
      const { data, error } = await supabase
        .from("entitlements")
        .select(`
          id, product_id, product_code, status, expires_at,
          products_v2:product_id(id, name, code, is_active)
        `)
        .eq("user_id", user.id)
        .order("expires_at", { ascending: false, nullsFirst: false });

      if (error) throw error;
      return data as Entitlement[];
    },
    enabled: !!user,
  });

  // A delayed module is already purchased, but is intentionally not an active
  // entitlement until its configured opening date or a manager's manual action.
  const { data: scheduledAccesses, isLoading: scheduledAccessesLoading } = useQuery({
    queryKey: ["user-scheduled-product-access", user?.id],
    queryFn: async () => {
      if (!user) return [];
      const { data, error } = await (supabase as any)
        .from("scheduled_product_access")
        .select(`
          id, status, access_delivery_mode, opens_at, purchase_confirmed_at,
          products_v2:product_id(name, code),
          tariffs:tariff_id(name, code)
        `)
        .eq("user_id", user.id)
        .in("status", ["scheduled", "activating", "failed"])
        .order("purchase_confirmed_at", { ascending: false });
      if (error) throw error;
      return data as ScheduledProductAccess[];
    },
    enabled: !!user,
  });

  // Fetch preregistrations
  const { data: preregistrations, isLoading: preregistrationsLoading, isError: preregistrationsError, refetch: refetchPreregistrations } = useQuery({
    queryKey: ["user-preregistrations", user?.id],
    queryFn: async () => {
      if (!user) return [];
      const { data, error } = await supabase
        .from("course_preregistrations")
        .select("id, product_code, tariff_name, status, created_at, notes")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });
      
      if (error) throw error;
      return data as CoursePreregistration[];
    },
    enabled: !!user,
  });

  const { data: siteRequests, isLoading: siteRequestsLoading, isError: siteRequestsError, refetch: refetchSiteRequests } = useQuery({
    queryKey: ["my-site-requests", user?.id],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_my_site_requests");
      if (error) throw error;
      return data;
    },
    enabled: !!user,
  });

  const handleCancelSubscription = async () => {
    if (!subscriptionToCancel) return;
    
    setIsProcessing(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error("Not authenticated");

      const { data, error } = await supabase.functions.invoke("subscription-actions", {
        body: {
          action: "cancel",
          subscription_id: subscriptionToCancel.id,
        },
      });

      if (error) throw error;
      if (!data.success) throw new Error(data.error || "Failed to cancel");

      toast.success("Подписка отменена", {
        description: data.cancel_at && new Date(data.cancel_at) > new Date()
          ? `Доступ сохранится до ${format(new Date(data.cancel_at), "d MMMM yyyy", { locale: ru })}`
          : data.cancel_at
            ? "Автоматическое продление отключено. Оплаченный период завершён."
            : "Автоматическое продление отключено.",
      });
      
      queryClient.invalidateQueries({ queryKey: ["user-subscriptions-v2"] });
      setDetailSheetOpen(false);
    } catch (error) {
      console.error("Cancel error:", error);
      toast.error("Не удалось подтвердить отмену подписки", {
        description: "Обратитесь в поддержку для проверки банковской подписки этой покупки.",
      });
    } finally {
      setIsProcessing(false);
      setCancelDialogOpen(false);
      setSubscriptionToCancel(null);
    }
  };

  const handleResumeSubscription = async (sub: SubscriptionV2) => {
    setIsProcessing(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error("Not authenticated");

      const { data, error } = await supabase.functions.invoke("subscription-actions", {
        body: {
          action: "resume",
          subscription_id: sub.id,
        },
      });

      if (error) {
        const msg = normalizeEdgeFunctionError(error, data);
        toast.error(msg);
        return;
      }
      if (!data?.success) {
        const msg = normalizeEdgeFunctionError(null, data) || data?.error || "Не удалось возобновить подписку";
        toast.error(msg);
        return;
      }

      toast.success("Подписка восстановлена");
      queryClient.invalidateQueries({ queryKey: ["user-subscriptions-v2"] });
      setDetailSheetOpen(false);
    } catch (error) {
      console.error("Resume error:", error);
      toast.error(normalizeEdgeFunctionError(error));
    } finally {
      setIsProcessing(false);
    }
  };

  const openCancelDialog = async (sub: SubscriptionV2) => {
    try {
      const {data,error} = await supabase.functions.invoke('subscription-self-service-policy',{body:{subscription_id:sub.id}});
      if(error || data?.kind !== 'monthly') {
        toast.error(data?.kind === 'installment' ? installmentCardNotice : unknownCardNotice);
        return;
      }
      setSubscriptionToCancel(sub);
      setCancelDialogOpen(true);
    } catch { toast.error(unknownCardNotice); }
  };

  const openSubscriptionDetail = (sub: SubscriptionV2) => {
    setSelectedSubscription(sub);
    setDetailSheetOpen(true);
  };

  const downloadReceipt = async (order: OrderV2) => {
    await generateOrderReceipt(order);
  };

  // The legacy PDF fallback must use the same proven payment as documents,
  // never the subscription's original joined order.
  const downloadSubscriptionReceipt = async (sub: SubscriptionV2) => {
    const paid = ordersError || subscriptionsError ? null
      : latestSubscriptionPayment(user?.id, sub, orders);
    if (!paid) {
      toast.error("Не удалось определить оплаченный заказ подписки. Обновите страницу.");
      return;
    }
    await generateSubscriptionReceipt({ ...sub, orders_v2: {
      ...paid.order, created_at: paid.payment.paid_at!, payments_v2: [paid.payment],
    } });
  };

  // STRICT active filter: only real active access (status active/trial/trialing) AND not expired.
  // past_due / unpaid / incomplete / pending — НЕ активные подписки, уезжают в историю.
  const ACTIVE_STATUSES = new Set(["active", "trial", "trialing"]);
  const activeSubscriptions = subscriptions?.filter(s => {
    const isExpired = s.access_end_at && new Date(s.access_end_at) < new Date();
    const statusOk = ACTIVE_STATUSES.has(String(s.status).toLowerCase());
    return statusOk && !isExpired;
  }) || [];

  // Deduplicate: keep only the subscription with the latest access_end_at per product
  // Prioritize non-canceled subscriptions over canceled ones
  const uniqueActiveSubscriptions = activeSubscriptions.reduce((acc, sub) => {
    const key = sub.products_v2?.id || 'unknown';
    const existing = acc.find(s => (s.products_v2?.id || 'unknown') === key);
    if (!existing) {
      acc.push(sub);
    } else {
      const existingCanceled = existing.canceled_at !== null;
      const currentCanceled = sub.canceled_at !== null;
      if (existingCanceled && !currentCanceled) {
        const idx = acc.indexOf(existing);
        acc[idx] = sub;
      } else if (!existingCanceled && currentCanceled) {
        // keep existing
      } else {
        const existingEnd = existing.access_end_at ? new Date(existing.access_end_at).getTime() : 0;
        const currentEnd = sub.access_end_at ? new Date(sub.access_end_at).getTime() : 0;
        if (currentEnd > existingEnd) {
          const idx = acc.indexOf(existing);
          acc[idx] = sub;
        }
      }
    }
    return acc;
  }, [] as SubscriptionV2[]);

  // History: subscriptions that are NOT in active set (expired OR non-active status like past_due/unpaid/incomplete/canceled-finished)
  const activeIds = new Set(uniqueActiveSubscriptions.map(s => s.id));
  const historySubscriptions = subscriptions?.filter(s => !activeIds.has(s.id)) || [];

  const activeSubscriptionProductIds = new Set(
    uniqueActiveSubscriptions
      .map((subscription) => subscription.products_v2?.id)
      .filter(Boolean),
  );
  const activeEntitlements = (entitlements || []).filter((entitlement) => {
    if (entitlement.status !== "active") return false;
    if (entitlement.expires_at && new Date(entitlement.expires_at) < new Date()) return false;
    if (entitlement.products_v2?.is_active === false) return false;
    if (entitlement.product_id && activeSubscriptionProductIds.has(entitlement.product_id)) return false;
    return !!(entitlement.product_id || entitlement.product_code);
  });

  // Payments tab: hide pure "in-progress" noise — only paid/failed/refunded matter to the user.
  // pending/processing/created — это шум без действий, не показываем.
  const VISIBLE_ORDER_STATUSES = new Set(["paid", "failed", "refunded"]);
  const VISIBLE_PAYMENT_STATUSES = new Set(["succeeded", "failed", "refunded"]);
  const visibleOrders = orders?.filter(o => {
    const orderOk = VISIBLE_ORDER_STATUSES.has(String(o.status).toLowerCase());
    const payOk = o.payments_v2?.some(p => VISIBLE_PAYMENT_STATUSES.has(String(p.status).toLowerCase()));
    return orderOk || payOk;
  }) || [];

  const selectedPayment = ordersError || subscriptionsError ? null
    : latestSubscriptionPayment(user?.id, selectedSubscription, orders);
  const receiptPayment = selectedPayment?.payment;
  const receiptProvider = receiptPayment?.provider;
  const receiptPaymentId = receiptPayment && (receiptProvider === 'stripe'
    || (receiptProvider === 'bepaid' && !!(receiptPayment.receipt_url
      || receiptPayment.provider_response?.transaction?.receipt_url))) ? receiptPayment.id : null;

  return (
    <DashboardLayout>
      <div className="max-w-4xl mx-auto w-full min-w-0 space-y-4 sm:space-y-6 px-3 sm:px-0">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-foreground">Мои покупки</h1>
          <p className="text-sm sm:text-base text-muted-foreground">Управление подписками и история платежей</p>
        </div>

        {pendingInstallments.isError
          ? <p className="text-sm text-muted-foreground">Не удалось загрузить ожидающие оформления. Попробуйте позже.</p>
          : <PendingInstallmentCards items={pendingInstallments.data || []} />}

        {/* Active Subscriptions */}
        <Card className="overflow-hidden">
          <CardHeader className="pb-3 px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 text-base sm:text-lg">
              <CreditCard className="h-5 w-5 shrink-0" />
              Активные подписки
            </CardTitle>
          </CardHeader>
          <CardContent className="px-3 sm:px-6">
            {subscriptionsLoading || entitlementsLoading ? (
              <div className="space-y-3">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
              </div>
            ) : uniqueActiveSubscriptions.length > 0 || activeEntitlements.length > 0 ? (
              <div className="space-y-3">
                {uniqueActiveSubscriptions.map((sub) => (
                  <SubscriptionListItem
                    key={sub.id}
                    subscription={sub}
                    userId={user?.id}
                    onClick={() => openSubscriptionDetail(sub)}
                  />
                ))}

                {activeEntitlements.map((entitlement) => (
                  <div
                    key={entitlement.id}
                    className="w-full flex items-start justify-between gap-3 p-4 sm:p-5 rounded-xl border border-border/60 bg-card"
                  >
                    <div className="min-w-0 space-y-2">
                      <EffectiveProductAccessNote userId={user?.id} productId={entitlement.product_id} />
                      <div className="flex items-center gap-2">
                        <BookOpen className="h-4 w-4 text-primary shrink-0" />
                        <h3 className="font-medium text-foreground text-sm sm:text-base">
                          {entitlement.products_v2?.name || entitlement.product_code || "Доступ к продукту"}
                        </h3>
                      </div>
                      <p className="text-xs sm:text-sm text-muted-foreground">
                        Оплаченный доступ
                        {entitlement.product_id === CB2_PRODUCT_ID ? "" : entitlement.expires_at
                          ? ` · действует до ${format(new Date(entitlement.expires_at), "d MMM yyyy", { locale: ru })}`
                          : " · бессрочно"}
                      </p>
                    </div>
                    <span className="text-xs font-medium text-green-700 bg-green-100 dark:bg-green-900/30 dark:text-green-400 rounded-full px-2.5 py-1">
                      Активен
                    </span>
                  </div>
                ))}
                
                {/* Telegram reminder for active subscriptions */}
                {!isTelegramLinked && (
                  <div className="rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 p-4 mt-4">
                    <div className="flex items-center gap-2 text-amber-800 dark:text-amber-200 mb-2">
                      <MessageCircle className="h-5 w-5" />
                      <span className="font-medium">Привяжите Telegram для получения доступов</span>
                    </div>
                    <p className="text-sm text-amber-700 dark:text-amber-300 mb-3">
                      Ссылки на чат и канал клуба будут отправлены автоматически после привязки.
                    </p>
                    <Button variant="outline" size="sm" onClick={() => window.location.href = '/dashboard'}>
                      Привязать Telegram
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-center py-8 text-muted-foreground">
                <CreditCard className="h-10 w-10 mx-auto mb-3 opacity-40" />
                <p className="text-sm">У вас пока нет активных подписок</p>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Paid modules with intentionally delayed access */}
        {(scheduledAccessesLoading || (scheduledAccesses?.length ?? 0) > 0) && (
          <Card className="overflow-hidden border-primary/15 bg-primary/[0.02]">
            <CardHeader className="pb-3 px-4 sm:px-6">
              <CardTitle className="flex items-center gap-2 text-base sm:text-lg">
                <Clock3 className="h-5 w-5 shrink-0 text-primary" />
                Купленные модули
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                Покупка подтверждена. Доступ откроется по условиям программы.
              </p>
            </CardHeader>
            <CardContent className="px-3 sm:px-6">
              {scheduledAccessesLoading ? (
                <div className="space-y-3">
                  <Skeleton className="h-20 w-full" />
                  <Skeleton className="h-20 w-full" />
                </div>
              ) : (
                <div className="space-y-3">
                  {(scheduledAccesses ?? []).map((access) => {
                    const productName = access.products_v2?.name || "Дополнительный модуль";
                    const tariffName = access.tariffs?.name;
                    const isFixedDate = access.access_delivery_mode === "fixed_date";
                    const opensAt = access.opens_at ? new Date(access.opens_at) : null;
                    const notice = isFixedDate && opensAt
                      ? `Доступ откроется ${formatInTimeZone(opensAt, "Europe/Minsk", "d MMMM yyyy 'в' HH:mm", { locale: ru })} по Минску.`
                      : "Доступ откроет администратор. Мы сообщим вам сразу после открытия.";
                    return (
                      <div key={access.id} className="flex items-start justify-between gap-3 rounded-xl border border-border/60 bg-card p-4 sm:p-5">
                        <div className="min-w-0 space-y-2">
                          <div className="flex items-center gap-2">
                            <LockKeyhole className="h-4 w-4 shrink-0 text-primary" />
                            <h3 className="font-medium text-foreground text-sm sm:text-base">{productName}</h3>
                          </div>
                          {tariffName && <p className="text-xs text-muted-foreground">{tariffName}</p>}
                          <p className="text-xs sm:text-sm text-muted-foreground">{notice}</p>
                        </div>
                        <span className="shrink-0 text-xs font-medium text-amber-800 bg-amber-100 dark:bg-amber-900/30 dark:text-amber-300 rounded-full px-2.5 py-1">
                          Куплен
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* History Section with Tabs */}
        <Card className="overflow-hidden">
          <CardHeader className="pb-3 px-4 sm:px-6">
            <CardTitle className="flex items-center gap-2 text-base sm:text-lg">
              <History className="h-5 w-5 shrink-0" />
              История
            </CardTitle>
          </CardHeader>
          <CardContent className="px-3 sm:px-6">
            <Tabs defaultValue="orders" className="w-full">
              <TabsList className="grid w-full grid-cols-3 mb-4 h-auto">
                <TabsTrigger value="orders" className="text-xs sm:text-sm py-2 px-1 sm:px-3">Платежи</TabsTrigger>
                <TabsTrigger value="subscriptions" className="text-xs sm:text-sm py-2 px-1 sm:px-3">
                  <span className="sm:hidden">Подписки</span>
                  <span className="hidden sm:inline">Прошлые подписки</span>
                </TabsTrigger>
                <TabsTrigger value="preregistrations" className="text-xs sm:text-sm py-2 px-1 sm:px-3">Заявки</TabsTrigger>
              </TabsList>

              <TabsContent value="orders">
                {ordersLoading ? (
                  <div className="space-y-3">
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                  </div>
                ) : visibleOrders && visibleOrders.length > 0 ? (
                  <div className="space-y-3">
                    {visibleOrders.map((order) => (
                      <OrderListItem key={order.id} order={order} />
                    ))}

                  </div>
                ) : (
                  <div className="text-center py-8 text-muted-foreground">
                    <ShoppingBag className="h-10 w-10 mx-auto mb-3 opacity-40" />
                    <p className="text-sm">История платежей пуста</p>
                  </div>
                )}
              </TabsContent>

              <TabsContent value="subscriptions">
                {subscriptionsLoading ? (
                  <div className="space-y-3">
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                  </div>
                ) : historySubscriptions.length > 0 ? (
                  <div className="space-y-3">
                    {historySubscriptions.map((sub) => (
                      <SubscriptionListItem
                        key={sub.id}
                        subscription={sub}
                    userId={user?.id}
                        onClick={() => openSubscriptionDetail(sub)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="text-center py-8 text-muted-foreground">
                    <History className="h-10 w-10 mx-auto mb-3 opacity-40" />
                    <p className="text-sm">Нет прошлых подписок</p>
                  </div>
                )}
              </TabsContent>

              <TabsContent value="preregistrations">
                <h3 className="font-medium mb-2">Заявки и предзаписи</h3>
                <p className="text-sm text-muted-foreground mb-4">
                  Здесь сохранены ваши обращения. Получение заявки само по себе не подтверждает оплату или доступ к продукту.
                </p>
                {preregistrationsLoading || siteRequestsLoading ? (
                  <div className="space-y-3">
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                  </div>
                ) : (
                  <div className="space-y-4">
                    {preregistrationsError && (
                      <div role="alert" className="rounded-xl border p-4 text-sm">
                        <p>Не удалось загрузить предзаписи на курсы.</p>
                        <Button variant="outline" size="sm" className="mt-2" onClick={() => void refetchPreregistrations()}>Попробовать снова</Button>
                      </div>
                    )}
                    {siteRequestsError && (
                      <div role="alert" className="rounded-xl border p-4 text-sm">
                        <p>Не удалось загрузить заявки с сайта.</p>
                        <Button variant="outline" size="sm" className="mt-2" onClick={() => void refetchSiteRequests()}>Попробовать снова</Button>
                      </div>
                    )}
                    {!!preregistrations?.length && (
                      <section aria-label="Предзаписи на курсы" className="space-y-3">
                        <h4 className="text-sm font-medium">Предзаписи на курсы</h4>
                        {preregistrations.map(prereg => <PreregistrationListItem key={prereg.id} preregistration={prereg} />)}
                      </section>
                    )}
                    {!!siteRequests?.length && (
                      <section aria-label="Заявки с сайта" className="space-y-3">
                        <h4 className="text-sm font-medium">Заявки с сайта</h4>
                        {siteRequests.map(request => <SiteRequestListItem key={request.id} request={request} />)}
                      </section>
                    )}
                    {!preregistrationsError && !siteRequestsError && !preregistrations?.length && !siteRequests?.length && (
                      <div className="text-center py-8 text-muted-foreground">
                        <ClipboardList className="h-10 w-10 mx-auto mb-3 opacity-40" />
                        <p className="text-sm">Пока нет заявок и предзаписей</p>
                      </div>
                    )}
                  </div>
                )}
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>
      </div>

      {/* Subscription Detail Sheet */}
      <SubscriptionDetailSheet
        userId={user?.id}
        subscription={selectedSubscription}
        open={detailSheetOpen}
        onOpenChange={setDetailSheetOpen}
        onCancel={openCancelDialog}
        onResume={handleResumeSubscription}
        onDownloadReceipt={downloadSubscriptionReceipt}
        lastPaidOrderId={selectedPayment?.order.id ?? null}
        receiptPaymentId={receiptPaymentId}
        isProcessing={isProcessing}
      />


      {/* Cancel Subscription Dialog */}
      <AlertDialog open={cancelDialogOpen} onOpenChange={setCancelDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Отменить подписку?</AlertDialogTitle>
            <AlertDialogDescription>
              {subscriptionToCancel && (
                <>
                  Подписка <strong>{subscriptionToCancel.products_v2?.code || "Подписка"}</strong> будет отменена.
                  <br />
                  {subscriptionToCancel.access_end_at && new Date(subscriptionToCancel.access_end_at) > new Date()
                    ? <>Доступ сохранится до окончания оплаченного периода — <strong>{format(new Date(subscriptionToCancel.access_end_at), "d MMMM yyyy", { locale: ru })}</strong>.</>
                    : subscriptionToCancel.access_end_at
                      ? <>Оплаченный период завершён. Отмена остановит дальнейшие попытки автоматического продления.</>
                      : <>Отмена остановит дальнейшие попытки автоматического продления.</>}
                  <br /><br />
                  Автоматическое продление будет отключено.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isProcessing}>Отмена</AlertDialogCancel>
            <SubscriptionSelfServiceControls subscriptionId={subscriptionToCancel?.id}>
            <AlertDialogAction
              onClick={handleCancelSubscription}
              disabled={isProcessing}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isProcessing ? "Отмена..." : "Да, отменить подписку"}
            </AlertDialogAction>
            </SubscriptionSelfServiceControls>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Order Documents Sheet */}
      <OrderDocuments
        orderId={documentsOrderId}
        open={!!documentsOrderId}
        onOpenChange={(open) => !open && setDocumentsOrderId(null)}
      />
    </DashboardLayout>
  );
}
