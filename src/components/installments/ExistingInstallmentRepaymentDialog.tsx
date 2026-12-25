import { useEffect, useRef, useState } from "react";
import {
  CalendarDays,
  CreditCard,
  FileText,
  Link2,
  Loader2,
  RefreshCw,
  Send,
  ShoppingBag,
  WalletCards,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { PaymentLinkSuccessPanel } from "@/components/payment/PaymentLinkSuccessPanel";
import {
  escapeTelegramHtml,
  sendPaymentLinkToTelegram,
} from "@/lib/sendPaymentLinkToTelegram";
import { resolveInstallmentTelegramRecipientUserId } from "@/lib/installmentTelegramRecipient";
import { cn } from "@/lib/utils";
import { normalizeEdgeFunctionErrorAsync } from "@/utils/normalizeEdgeFunctionError";
import type { UiPlan } from "@/hooks/useContactInstallmentsData";

type Quote = {
  rounding_minor?: number;
  fingerprint: string;
  payment_type: "one_time" | "subscription";
  remaining_minor: number;
  schedule_minor: number[];
  interval_days: number;
  replaces_live_mandate: boolean;
  preserves_purchase: true;
  changes_access: false;
};

type BusyAction = "recover" | "quote" | "create" | "create_and_send" | "send" | null;

type ActiveRepaymentLink = {
  publicUrl: string;
  quote: Quote;
};

interface ExistingInstallmentRepaymentDialogProps {
  plan: UiPlan;
  userId?: string | null;
  userName?: string | null;
  userEmail?: string | null;
  telegramUserId?: number | null;
}

const money = (minor: number, currency = "BYN") =>
  `${(minor / 100).toLocaleString("ru-RU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;

const countLabel = (count: number) => {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return "платёж";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "платежа";
  return "платежей";
};

const loadActiveRepaymentLink = async (
  orderId: string,
  paymentType: "one_time" | "subscription",
): Promise<ActiveRepaymentLink | null> => {
  const { data, error } = await supabase.functions.invoke(
    "admin-create-public-link",
    {
      body: {
        repayment: {
          action: "get_active",
          order_id: orderId,
          payment_type: paymentType,
        },
      },
    },
  );
  if (error || data?.success === false || data?.error) {
    throw new Error(
      error
        ? await normalizeEdgeFunctionErrorAsync(error, data)
        : data?.error || "Не удалось проверить существующую ссылку",
    );
  }
  const active = data?.active_link;
  if (!active?.public_url || !active?.quote) return null;
  return {
    publicUrl: String(active.public_url),
    quote: active.quote as Quote,
  };
};

const ERROR_MESSAGES: Record<string, string> = {
  repayment_checkout_requires_review: "Оформление требует ручной сверки. После открытия разовой страницы и истечения 24 часов или отказа 4xx повторный запрос в банк запрещён: нужны положительное подтверждение банка и два разных сотрудника.",
  repayment_recovery_bank_proof_required: "Банк не подтвердил безопасный исход этой попытки. Блокировка сохранена. При неизвестном результате нужен номер подтверждения банка и независимая проверка двух сотрудников.",
  repayment_recovery_schedule_changed: "График изменился после создания ссылки. Нужна ручная сверка; восстановление заблокировано.",
  repayment_recovery_provider_binding_requires_review: "Связь созданной подписки не завершена. Нужна сверка и подтверждение её отмены в банке.",
  repayment_rounding_not_allowed: "Списание округления допускается только до 0,01 BYN для подтверждённого остатка ЗГ27 и только один раз на заказ.",
  autopay_requires_equal_remaining_payments:
    "Для автоплатежей остаток должен делиться на равные платежи.",
  repayment_cancel_requires_review: "Результат отмены автосписания требует проверки. Не создавайте новую ссылку повторно.",
  repayment_live_mandate_requires_reconciliation: "Сначала нужна сверка действующего банковского автосписания. График и ссылка не изменены.",
  repayment_auto_renew_requires_review: "У подписки включено обычное автопродление. Перед заменой нужна ручная проверка.",
  repayment_uncertain_replacement_hold: "Предыдущая ссылка требует сверки. Повторная замена заблокирована.",
  repayment_uncertain_charge_hold: "Есть незавершённое или неопределённое списание. Сначала нужна сверка платежа.",
  repayment_schedule_cannot_grow: "Количество платежей не может превышать оставшийся график.",
  repayment_below_minimum: "Один платёж не может быть меньше 1 BYN.",
  repayment_quote_changed:
    "Баланс рассрочки изменился. Закройте окно, обновите карточку и рассчитайте график заново.",
  installment_agreement_requires_review:
    "Эта рассрочка требует ручной проверки перед созданием новой ссылки.",
  installment_multiple_live_mandates:
    "Найдено несколько активных автосписаний. Сначала нужна ручная проверка.",
};

export function ExistingInstallmentRepaymentDialog({
  plan,
  userId,
  userName,
  userEmail,
  telegramUserId,
}: ExistingInstallmentRepaymentDialogProps) {
  // Сама оплата остаётся привязана к plan.orderId, но Telegram отправляется
  // текущему пользователю открытой карточки контакта — так же, как в общем
  // диалоге создания платёжной ссылки. user_id старой сделки нужен только как
  // безопасный fallback для standalone-режима без карточки контакта.
  const telegramRecipientUserId = resolveInstallmentTelegramRecipientUserId(
    userId,
    plan.userId,
  );
  const naturalRemainingCount = Number.isFinite(plan.remainingTotal)&&Number.isFinite(plan.perPayment)&&plan.perPayment>0 ? Math.max(1,Math.ceil(plan.remainingTotal/Math.max(plan.perPayment,1))) : 2;
  const remainingCycles=plan.totalCycles-plan.paidCycles;
  const maximumCount=Number.isInteger(remainingCycles)?Math.max(1,remainingCycles):1;
  const singleRemaining = maximumCount < 2;
  const defaultCount = Math.max(2, naturalRemainingCount);
  const [open, setOpen] = useState(false);
  const [paymentType, setPaymentType] = useState<"one_time" | "subscription">(
    !singleRemaining && naturalRemainingCount >= 2 ? "subscription" : "one_time",
  );
  const [count, setCount] = useState(defaultCount);
  const [reason, setReason] = useState(
    "Клиент запросил новую ссылку и переразбиение остатка рассрочки",
  );
  const [bankEvidenceConfirmed,setBankEvidenceConfirmed]=useState(false);
  const [bankEvidence,setBankEvidence]=useState("");
  const [roundingConfirmed,setRoundingConfirmed]=useState(false);
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const requestId = useRef(crypto.randomUUID());
  const activeLookupDone = useRef(false);

  const resetQuote = () => {
    setQuote(null);
    setLink(null);
    setReplaceConfirmed(false);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && busyAction) return;
    setOpen(nextOpen);
    if (!nextOpen) {
      resetQuote();
      setRoundingConfirmed(false);
      setBankEvidence("");setBankEvidenceConfirmed(false);
      requestId.current = crypto.randomUUID();
      activeLookupDone.current = false;
    }
  };

  const selectedCount = paymentType === "one_time" ? 1 : count;

  useEffect(() => {
    if (!open || activeLookupDone.current) return;
    activeLookupDone.current = true;
    let cancelled = false;

    const recoverActiveLink = async () => {
      setBusyAction("recover");
      try {
        const active = await loadActiveRepaymentLink(plan.orderId, paymentType);
        if (!cancelled && active) {
          setPaymentType(active.quote.payment_type);
          setCount(Math.max(2, active.quote.schedule_minor.length));
          setQuote(active.quote);
          setLink(active.publicUrl);
        }
      } catch (error) {
        if (!cancelled) {
          toast.error(
            error instanceof Error
              ? error.message
              : "Не удалось проверить существующую ссылку",
          );
        }
      } finally {
        if (!cancelled) setBusyAction(null);
      }
    };

    void recoverActiveLink();
    return () => {
      cancelled = true;
    };
  }, [open, paymentType, plan.orderId]);

  const recoverCheckout = async () => {
    setBusyAction('recover');
    try {
      const {data,error}=await supabase.functions.invoke('admin-create-public-link',{body:{repayment:{action:'recover',order_id:plan.orderId,payment_type:paymentType,evidence_reference:bankEvidence.trim()}}});
      if(error||data?.success!==true)throw new Error(error?await normalizeEdgeFunctionErrorAsync(error,data):ERROR_MESSAGES[data?.error]||data?.error||'Восстановление требует проверки');
      if(data.recovery==='second_admin_required'){toast.info('Нужен второй сотрудник с правом редактирования платежей. Он должен независимо проверить то же подтверждение банка и повторить восстановление.');return;}
      toast.success('Оформление восстановлено. График и фактические платежи сохранены.');
      const active=await loadActiveRepaymentLink(plan.orderId,paymentType);
      if(active){setLink(active.publicUrl);setQuote(active.quote);}
    } catch(error){toast.error(error instanceof Error?(ERROR_MESSAGES[error.message]||error.message):'Восстановление требует проверки');}
    finally{setBusyAction(null);}
  };

  const requestQuote = async () => {
    setBusyAction("quote");
    try {
      const { data, error } = await supabase.functions.invoke(
        "admin-create-public-link",
        {
          body: {
            repayment: {
              action: "quote",
              order_id: plan.orderId,
              payment_type: paymentType,
              count: selectedCount,
              interval_days: 30,
              rounding_writeoff_confirmed: roundingConfirmed,
            },
          },
        },
      );
      if (error || data?.success === false || data?.error) {
        throw new Error(
          error
            ? await normalizeEdgeFunctionErrorAsync(error, data)
            : data?.error || "Не удалось рассчитать график",
        );
      }
      setQuote(data.quote as Quote);
      setLink(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Не удалось рассчитать график";
      toast.error(ERROR_MESSAGES[message] || message);
    } finally {
      setBusyAction(null);
    }
  };

  const buildTelegramMessage = (createdQuote: Quote) => {
    const typeLine =
      createdQuote.payment_type === "subscription"
        ? `Автоплатежи · ${createdQuote.schedule_minor.length} ${countLabel(createdQuote.schedule_minor.length)} · каждые ${createdQuote.interval_days} дней`
        : "Разовый платёж всего остатка";
    return `💳 <b>Оплата остатка по рассрочке</b>

📦 Продукт: ${escapeTelegramHtml(plan.productName)}
📋 Тариф: ${escapeTelegramHtml(plan.tariffName)}
💰 Остаток: ${money(createdQuote.remaining_minor, plan.currency)}
📅 Тип: ${typeLine}`;
  };

  const sendLink = async (paymentUrl: string, createdQuote: Quote) => {
    if (!telegramRecipientUserId) throw new Error("У контакта нет пользователя для отправки");
    await sendPaymentLinkToTelegram({
      userId: telegramRecipientUserId,
      paymentUrl,
      message: buildTelegramMessage(createdQuote),
    });
  };

  const createLink = async (sendImmediately: boolean) => {
    if (!quote) return;
    setBusyAction(sendImmediately ? "create_and_send" : "create");
    try {
      const { data, error } = await supabase.functions.invoke(
        "admin-create-public-link",
        {
          body: {
            repayment: {
              action: "create",
              order_id: plan.orderId,
              payment_type: paymentType,
              count: selectedCount,
              interval_days: 30,
              rounding_writeoff_confirmed: roundingConfirmed,
              expected_fingerprint: quote.fingerprint,
              replace_mandate_confirmed: replaceConfirmed,
              request_id: requestId.current,
              reason: reason.trim(),
            },
          },
        },
      );
      if (error || data?.success === false || data?.error) {
        throw new Error(
          error
            ? await normalizeEdgeFunctionErrorAsync(error, data)
            : data?.error || "Не удалось создать ссылку",
        );
      }

      const publicUrl = String(data.public_url);
      setLink(publicUrl);

      if (sendImmediately) {
        try {
          await sendLink(publicUrl, quote);
          toast.success("Ссылка создана и отправлена клиенту в Telegram");
        } catch (telegramError) {
          toast.warning(
            `Ссылка создана, но отправка в Telegram не удалась: ${
              telegramError instanceof Error ? telegramError.message : "неизвестная ошибка"
            }`,
          );
        }
      } else {
        toast.success("Ссылка на оплату создана");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Не удалось создать ссылку";
      toast.error(ERROR_MESSAGES[message] || message);
    } finally {
      setBusyAction(null);
    }
  };

  const sendCreatedLink = async () => {
    if (!link || !quote) return;
    setBusyAction("send");
    try {
      // Перечитываем непосредственно перед внешней отправкой: просроченную или
      // деактивированную после открытия окна ссылку клиенту не отправляем.
      const active = await loadActiveRepaymentLink(plan.orderId, quote.payment_type);
      if (!active) {
        setLink(null);
        setQuote(null);
        throw new Error("Активная ссылка больше недоступна. Рассчитайте график заново");
      }
      setLink(active.publicUrl);
      setQuote(active.quote);
      await sendLink(active.publicUrl, active.quote);
      toast.success("Ссылка отправлена клиенту в Telegram");
    } catch (error) {
      toast.error(
        `Не удалось отправить ссылку: ${
          error instanceof Error ? error.message : "неизвестная ошибка"
        }`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  const isCountValid = Number.isInteger(count) && count >= 2 && count <= Math.min(60, maximumCount);
  const canCreate =
    Boolean(quote) &&
    !busyAction &&
    reason.trim().length > 0 &&
    replaceConfirmed && !quote?.replaces_live_mandate;

  const recoveryPanel = (
    <details className="rounded-xl border p-4 text-sm">
                <summary className="cursor-pointer font-medium">Восстановить незавершённое оформление</summary>
                <p className="mt-2 text-muted-foreground">До обращения в банк оформление можно восстановить сразу. Для созданной подписки сервер проверит её в банке. При неизвестном результате блокировка сохраняется: нужны подтверждение банка об отсутствии денег, живого мандата и незавершённых запросов по этой попытке и проверки двух разных сотрудников. Действующее списание восстановлением не отменяется.</p>
                <Label htmlFor="repayment-bank-case">Номер подтверждения банка (только для неизвестной попытки)</Label>
                <Input id="repayment-bank-case" value={bankEvidence} onChange={e=>{setBankEvidence(e.target.value);setBankEvidenceConfirmed(false);}} placeholder="BANKCASE:номер-обращения" maxLength={159}/>
                <Label className="mt-2 flex items-start gap-2"><Checkbox checked={bankEvidenceConfirmed} onCheckedChange={v=>setBankEvidenceConfirmed(v===true)}/><span>Независимо проверил подтверждение банка по этой попытке: денег, живого мандата и отложенных запросов нет. Подтверждение сохранится в аудите.</span></Label>
                <Button type="button" className="mt-2" variant="outline" disabled={Boolean(busyAction)||(Boolean(bankEvidence.trim())&&!bankEvidenceConfirmed)} onClick={recoverCheckout}>Проверить и восстановить оформление</Button>
              </details>
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button
          size="sm"
          className="gap-1.5"
          disabled={plan.uiStatus!=="review"&&(plan.uiStatus!=="active"||!Number.isFinite(plan.remainingTotal)||plan.remainingTotal<=0)}
        >
          <Link2 className="h-3.5 w-3.5" />
          {plan.uiStatus==="review"?"Проверить и восстановить оформление":"Создать ссылку на остаток"}
        </Button>
      </DialogTrigger>

      <DialogContent className="max-h-[calc(100dvh-1.5rem)] w-[min(94vw,760px)] overflow-y-auto overflow-x-hidden p-4 sm:max-w-[760px] sm:p-6">
        <DialogHeader className="pr-6 text-left">
          <DialogTitle className="flex items-center gap-2 text-lg">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10">
              <WalletCards className="h-5 w-5 text-primary" />
            </span>
            Оплата по существующей рассрочке
          </DialogTitle>
          <DialogDescription className="leading-5">
            Платёж погасит остаток этой сделки. Новый продукт, новая сделка и дополнительный доступ не создаются.
          </DialogDescription>
        </DialogHeader>

        {link && quote ? (
          <div className="pt-2">
            <PaymentLinkSuccessPanel
              url={link}
              summary={(
                <>
                  <span className="font-medium text-foreground">{plan.productName}</span>
                  <span> · {plan.tariffName}</span>
                  <br />
                  <span>
                    {quote.payment_type === "subscription"
                      ? `${quote.schedule_minor.length} × ${money(quote.schedule_minor[0], plan.currency)}`
                      : money(quote.remaining_minor, plan.currency)}
                  </span>
                </>
              )}
              canSendTelegram={Boolean(telegramUserId && telegramRecipientUserId)}
              isSendingTelegram={busyAction === "send"}
              onSendTelegram={sendCreatedLink}
            />
            <div className="mt-4">{recoveryPanel}</div>
            <Button
              type="button"
              variant="ghost"
              className="mt-2 w-full"
              onClick={() => handleOpenChange(false)}
            >
              Готово
            </Button>
          </div>
        ) : (
          <>
            <div className="space-y-4 py-2">
              {(userName || userEmail) && (
                <div className="rounded-xl border bg-muted/35 p-3 sm:p-4">
                  <p className="truncate font-medium">{userName || "Клиент"}</p>
                  {userEmail && (
                    <p className="truncate text-sm text-muted-foreground">{userEmail}</p>
                  )}
                </div>
              )}

              <div className="rounded-xl border bg-card p-4">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-500/10">
                    <ShoppingBag className="h-4 w-4 text-indigo-500" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Выбранная сделка
                    </p>
                    <p className="mt-1 font-semibold leading-5">{plan.productName}</p>
                    <p className="text-sm text-muted-foreground">Тариф «{plan.tariffName}»</p>
                  </div>
                  {plan.orderNumber && (
                    <span className="hidden max-w-36 truncate rounded-md bg-muted px-2 py-1 font-mono text-[11px] text-muted-foreground sm:block">
                      {plan.orderNumber}
                    </span>
                  )}
                </div>

                <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <div className="rounded-lg bg-muted/45 p-3">
                    <p className="text-xs text-muted-foreground">Стоимость</p>
                    <p className="mt-1 font-semibold">{Number.isFinite(plan.effectiveTotal)?plan.effectiveTotal.toFixed(2):"Требуется сверка"} {plan.currency}</p>
                  </div>
                  <div className="rounded-lg bg-emerald-500/[0.07] p-3">
                    <p className="text-xs text-muted-foreground">Оплачено</p>
                    <p className="mt-1 font-semibold text-emerald-700 dark:text-emerald-400">
                      {Number.isFinite(plan.paidTotal)?plan.paidTotal.toFixed(2):"Требуется сверка"} {plan.currency}
                    </p>
                  </div>
                  <div className="col-span-2 rounded-lg bg-primary/[0.07] p-3 sm:col-span-1">
                    <p className="text-xs text-muted-foreground">Остаток</p>
                    <p className="mt-1 text-lg font-bold text-primary">
                      {Number.isFinite(plan.remainingTotal)?plan.remainingTotal.toFixed(2):"Требуется сверка"} {plan.currency}
                    </p>
                  </div>
                </div>
              </div>

              {recoveryPanel}
              <div className="rounded-xl border bg-card p-4 space-y-3">
                <Label>Как принять остаток</Label>
                <RadioGroup
                  value={paymentType}
                  onValueChange={(value) => {
                    if (singleRemaining && value !== "one_time") return;
                    const nextType = value as typeof paymentType;
                    setPaymentType(nextType);
                    setRoundingConfirmed(false);
                    if (nextType === "subscription" && count < 2) setCount(defaultCount);
                    resetQuote();
                  }}
                  className="grid gap-2 sm:grid-cols-2"
                >
                  <Label
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 font-normal transition-colors",
                      paymentType === "one_time" && "border-primary bg-primary/[0.05] ring-1 ring-primary",
                    )}
                  >
                    <RadioGroupItem value="one_time" className="mt-0.5" />
                    <span>
                      <span className="flex items-center gap-2 font-medium">
                        <CreditCard className="h-4 w-4" /> Разовый платёж
                      </span>
                      <span className="mt-1 block text-xs leading-4 text-muted-foreground">
                        Клиент оплачивает весь остаток один раз
                      </span>
                    </span>
                  </Label>
                  <Label
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 font-normal transition-colors",
                      paymentType === "subscription" && "border-primary bg-primary/[0.05] ring-1 ring-primary",
                    )}
                  >
                    <RadioGroupItem value="subscription" className="mt-0.5" disabled={singleRemaining} />
                    <span>
                      <span className="flex items-center gap-2 font-medium">
                        <RefreshCw className="h-4 w-4" /> Автоплатежи
                      </span>
                      <span className="mt-1 block text-xs leading-4 text-muted-foreground">
                        Первый платёж сейчас, остальные каждые 30 дней
                      </span>
                    </span>
                  </Label>
                </RadioGroup>

                {paymentType === "subscription" && (
                  <div className="space-y-2 pt-1">
                    <Label htmlFor="repayment-count">Количество оставшихся платежей</Label>
                    <Input
                      id="repayment-count"
                      type="number"
                      min={2}
                      max={Math.min(60, maximumCount)}
                      value={count}
                      onChange={(event) => {
                        setCount(Number(event.target.value));
                        setRoundingConfirmed(false);
                        resetQuote();
                      }}
                    />
                    <p className="text-xs leading-4 text-muted-foreground">
                      Остаток будет разделён поровну. Интервал между списаниями — 30 дней.
                    </p>
                  </div>
                )}
              </div>

              <div className="rounded-xl border bg-card p-4 space-y-2">
                <Label htmlFor="repayment-reason" className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-muted-foreground" />
                  Причина изменения графика
                </Label>
                <Textarea
                  id="repayment-reason"
                  value={reason}
                  maxLength={1000}
                  rows={2}
                  onChange={(event) => setReason(event.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  Причина сохранится в журнале действий по сделке.
                </p>
              </div>

              {plan.roundingEligible && paymentType==='subscription' && Math.round(plan.remainingTotal*100)%selectedCount===1 && (
                <Label className="flex items-start gap-3 rounded-lg border p-3">
                  <Checkbox checked={roundingConfirmed} disabled={Boolean(busyAction)||Boolean(link)} onCheckedChange={v=>{setRoundingConfirmed(v===true);resetQuote();}} />
                  <span>Подтверждаю списание 0,01 BYN округления, чтобы разделить остаток на равные платежи. Списание сохранится в аудите; суммы фактических платежей не увеличатся.</span>
                </Label>
              )}
              {quote && (
                <div className="rounded-xl border border-primary/25 bg-primary/[0.04] p-4 text-sm">
                  <div className="mb-3 flex items-center gap-2">
                    <CalendarDays className="h-4 w-4 text-primary" />
                    <p className="font-semibold">Новый график</p>
                    <span className="ml-auto rounded-full bg-background px-2 py-1 text-xs text-muted-foreground">
                      Итого {money(quote.remaining_minor, plan.currency)}
                    </span>
                  </div>
                  <div className="space-y-2">
                    {quote.schedule_minor.map((amount, index) => (
                      <div
                        key={`${index}-${amount}`}
                        className="flex items-center justify-between rounded-lg border bg-background/80 px-3 py-2.5"
                      >
                        <span className="flex items-center gap-2 text-muted-foreground">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                            {index + 1}
                          </span>
                          {index === 0 ? "Сегодня" : `Через ${quote.interval_days * index} дней`}
                        </span>
                        <b>{money(amount, plan.currency)}</b>
                      </div>
                    ))}
                  </div>

                  {quote.rounding_minor===1 && <p className="mt-3">Дополнительно будет списано 0,01 BYN округления. Заказ будет погашен после фактической оплаты нового графика.</p>}
                  {quote.replaces_live_mandate && <p className="mt-3 text-amber-700 dark:text-amber-400">У рассрочки есть действующее банковское автосписание. Создание новой ссылки заблокировано до сверки и отдельной отмены. Текущий график сохранён.</p>}
                  {quote && (
                    <Label className="mt-3 flex cursor-pointer items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] p-3 font-normal">
                      <Checkbox
                        checked={replaceConfirmed}
                        onCheckedChange={(checked) => setReplaceConfirmed(checked === true)}
                        className="mt-0.5"
                      />
                      <span className="leading-5">
                        Подтверждаю закрытие старых неоплаченных строк графика и создание ссылки на остаток. Замена при действующем банковском автосписании заблокирована до сверки.
                      </span>
                    </Label>
                  )}
                </div>
              )}
            </div>

            <DialogFooter className="gap-2 sm:gap-2">
              {!quote ? (
                <>
                  <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                    Отмена
                  </Button>
                  <Button
                    type="button"
                    onClick={requestQuote}
                    disabled={
                      Boolean(busyAction) ||
                      !reason.trim() ||
                      (paymentType === "subscription" && !isCountValid)
                    }
                  >
                    {busyAction === "quote" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Рассчитать график
                  </Button>
                </>
              ) : (
                <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
                  <Button type="button" variant="outline" onClick={resetQuote} disabled={Boolean(busyAction)}>
                    Изменить
                  </Button>
                  <Button
                    type="button"
                    variant={telegramUserId && telegramRecipientUserId ? "outline" : "default"}
                    onClick={() => createLink(false)}
                    disabled={!canCreate}
                  >
                    {busyAction === "create" ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Link2 className="mr-2 h-4 w-4" />
                    )}
                    Создать ссылку
                  </Button>
                  {telegramUserId && telegramRecipientUserId && (
                    <Button
                      type="button"
                      className="sm:col-span-2"
                      onClick={() => createLink(true)}
                      disabled={!canCreate}
                    >
                      {busyAction === "create_and_send" ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : (
                        <Send className="mr-2 h-4 w-4" />
                      )}
                      Создать и отправить в Telegram
                    </Button>
                  )}
                </div>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
