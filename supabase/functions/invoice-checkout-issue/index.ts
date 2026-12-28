import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { assertZg27Checkout, Zg27CheckoutError, type Zg27InvoiceAccessContext } from '../_shared/zg27-checkout-guard.ts';
import { claimPendingPurchase, finishCheckoutAttempt } from '../_shared/pending-purchase.ts';
/**
 * invoice-checkout-issue
 * ────────────────────────────────────────────────────────────────────────────
 * Атомарная выписка счёта для сценария legal_entity / entrepreneur +
 * bank_transfer. Источник реквизитов — public.client_legal_details
 * (та же таблица, что используется в Настройки → Реквизиты для документов
 * и canonical-document-generate-strict).
 *
 * Что делает:
 *   1. Проверяет auth (JWT пользователя) и валидность оффера/продукта.
 *   2. Загружает запись из client_legal_details, проверяет ownership и
 *      что client_type ∈ (legal_entity, entrepreneur).
 *   3. Ресолвит CRM-роутинг оффера (pipeline_id + stage_on_pending).
 *   4. Создаёт запись в orders_v2:
 *        - payer_type — из client_type (legal_entity | entrepreneur)
 *        - status = 'draft'
 *        - pipeline_id / pipeline_stage_id = stage_on_pending
 *        - meta.checkout_kind = 'invoice'
 *        - meta.awaits_payment = true
 *        - meta.invoice_number
 *        - meta.legal_details_id
 *        - meta.purchase_snapshot — whitelisted snapshot (leg_/ent_ prefixes + банк)
 *        - meta.document_data._provenance.customer_legal_details_id — чтобы
 *          canonical-document-generate-strict взял именно эту запись.
 *   5. Вызывает canonical-document-generate-strict с флагом
 *      pre_payment_invoice: true — PDF-счёт формируется до оплаты.
 *
 * Обратная совместимость: тело запроса может нести `requisites_id` вместо
 * `legal_details_id` — legacy alias на переходный период (клиент шлёт только
 * legal_details_id).
 */
import {cbAlumniOfferAllowed} from '../_shared/sales-runtime/checkout-auth.ts';
import {
  createClient,
  SupabaseClient,
} from "npm:@supabase/supabase-js@2";
import { resolveOfferRouting } from "../_shared/crm-routing.ts";
import {
  ComposableCheckoutError,
  resolveComposableCheckout,
} from "../_shared/resolve-composable-checkout.ts";
import { materializeComposableOrderGroup } from "../_shared/materialize-composable-order-group.ts";
import { buildPurchaseCompositionTitle } from "../_shared/purchase-composition-title.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

interface IssueBody {
  product_id: string;
  offer_id: string;
  addon_offer_ids?: string[];
  legal_details_id?: string;
  requisites_id?: string; // legacy alias
}

/** Whitelist snapshot полей реквизитов для orders_v2.meta.purchase_snapshot. */
function buildRequisitesSnapshot(row: Record<string, unknown>) {
  const keys = [
    "client_type",
    // legal entity
    "leg_org_form",
    "leg_name",
    "leg_unp",
    "leg_address",
    "leg_address_structured",
    "leg_director_position",
    "leg_director_name",
    "leg_acts_on_basis",
    // entrepreneur
    "ent_name",
    "ent_unp",
    "ent_address",
    "ent_address_structured",
    "ent_acts_on_basis",
    // shared
    "bank_account",
    "bank_name",
    "bank_code",
    "phone",
    "email",
    // GRP registry stamp
    "grp_registration_date",
    "grp_status_name",
    "grp_tax_office_name",
    "grp_last_fetched_at",
  ] as const;
  const snap: Record<string, unknown> = {};
  for (const k of keys) if (row[k] !== undefined) snap[k] = row[k];
  return snap;
}

Deno.serve(async (req) => {
if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
return withAdminMfaGate(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return json({ error: "unauthorized" }, 401);
  }

  const userClient: SupabaseClient = createClient(url, anon, {
    global: { headers: { Authorization: authHeader } },
  });
  const admin: SupabaseClient = createClient(url, service);

  const { data: authData } = await userClient.auth.getUser();
  const user = authData?.user;
  if (!user) return json({ error: "unauthorized" }, 401);

  let body: IssueBody;
  try {
    body = (await req.json()) as IssueBody;
  } catch {
    return json({ error: "bad_json" }, 400);
  }
  const legalDetailsId = body.legal_details_id || body.requisites_id;
  if (!body?.product_id || !body?.offer_id || !legalDetailsId) {
    return json({ error: "missing_fields" }, 400);
  }

  if (!await cbAlumniOfferAllowed(admin,body.offer_id,user.id,true)) return json({error:'alumni_eligibility_required'},403);

  let composableQuote;
  try {
    composableQuote = await resolveComposableCheckout(admin, {
      parentOfferId: body.offer_id,
      addonOfferIds: body.addon_offer_ids ?? [],
    });
  } catch (error) {
    if (error instanceof ComposableCheckoutError) {
      return json({ error: error.code }, error.status);
    }
    return json({ error: "quote_failed" }, 500);
  }
  const primaryQuoteItem = composableQuote.items[0];
  if (primaryQuoteItem.product_id !== body.product_id) {
    return json({ error: "quote_product_mismatch" }, 400);
  }

  // ZG27: the authenticated buyer may invoice only the full price of their own
  // participation category, without add-ons or price adjustments.
  let zg27InvoiceAccess: Zg27InvoiceAccessContext | undefined;
  try {
    const quote = await assertZg27Checkout({ db: admin, userId: user.id, productId: body.product_id,
      tariffId: primaryQuoteItem.tariff_id, offerId: body.offer_id, amountMinor: Math.round(Number(composableQuote.total) * 100),
      currency: composableQuote.currency, installmentCount: 1, allowSelfInvoice: true });
    if (quote.applicable) {
      if (!quote.invoiceAccess) return json({ error: 'zg27_invoice_unavailable' }, 409);
      if (composableQuote.items.length !== 1 || Number(composableQuote.adjustment_amount ?? 0) !== 0) {
        return json({ error: 'zg27_invoice_composition_unsupported' }, 403);
      }
      zg27InvoiceAccess = quote.invoiceAccess;
    }
  } catch (error) { return json({ error: error instanceof Zg27CheckoutError ? error.code : 'zg27_eligibility_unavailable' }, error instanceof Zg27CheckoutError ? error.status : 503); }

  // 1. Профиль пользователя (profiles.user_id = auth.user.id).
  const { data: profile } = await admin
    .from("profiles")
    .select("id, email, full_name")
    .eq("user_id", user.id)
    .maybeSingle();
  if (!profile) return json({ error: "profile_not_found" }, 404);

  // 2. Реквизиты из client_legal_details — принадлежат этому профилю?
  const { data: ld } = await admin
    .from("client_legal_details")
    .select("*")
    .eq("id", legalDetailsId)
    .maybeSingle();
  if (!ld || ld.profile_id !== profile.id) {
    return json({ error: "requisites_forbidden" }, 403);
  }
  if (ld.client_type !== "legal_entity" && ld.client_type !== "entrepreneur") {
    return json({ error: "requisites_wrong_type" }, 400);
  }

  // 3. Оффер + тариф + продукт.
  const { data: offer } = await admin
    .from("tariff_offers")
    .select("id, tariff_id, amount, is_active, meta")
    .eq("id", body.offer_id)
    .maybeSingle();
  if (!offer || !offer.is_active) return json({ error: "offer_not_available" }, 404);

  const { data: tariff } = await admin
    .from("tariffs")
    .select("id, name, code, product_id")
    .eq("id", offer.tariff_id)
    .maybeSingle();
  if (!tariff || tariff.product_id !== body.product_id) {
    return json({ error: "tariff_product_mismatch" }, 400);
  }

  const { data: product } = await admin
    .from("products_v2")
    .select("id, name, public_title, currency")
    .eq("id", body.product_id)
    .maybeSingle();
  if (!product) return json({ error: "product_not_found" }, 404);

  // 4. CRM routing.
  const routing = await resolveOfferRouting(admin, offer.id);
  const routingSnapshot = routing.ok ? routing.snapshot : null;

  // 5. Order number → invoice number.
  const { data: numData, error: numErr } = await admin.rpc(
    "generate_order_number",
  );
  if (numErr || !numData) {
    return json({ error: "generate_order_number_failed", message: numErr?.message }, 500);
  }
  const orderNumber = numData as string;
  let invoiceNumber = orderNumber;

  // 6. Create order.
  const payerType: "legal_entity" | "entrepreneur" =
    ld.client_type === "entrepreneur" ? "entrepreneur" : "legal_entity";

  const requisitesSnapshot = buildRequisitesSnapshot(ld);

  const orderMeta: Record<string, unknown> = {
    source: "invoice_checkout",
    checkout_kind: "invoice",
    awaits_payment: true,
    invoice_number: invoiceNumber,
    legal_details_id: ld.id,
    purchase_snapshot: {
      client_type: ld.client_type,
      requisites: requisitesSnapshot,
      captured_at: new Date().toISOString(),
    },
    ...(zg27InvoiceAccess ? { zg27_invoice_access: zg27InvoiceAccess } : {}),
    composable_checkout: composableQuote,
    // Подсказка для canonical-document-generate-strict: он умеет брать
    // client_legal_details по _provenance.customer_legal_details_id.
    document_data: {
      ...(zg27InvoiceAccess ? { service_period_from: zg27InvoiceAccess.service_period_from,
        service_period_to: zg27InvoiceAccess.service_period_to, months_count: null } : {}),
      service_name: (() => {
        const items = composableQuote.items ?? [];
        const primary = items.find((i: any) => i?.role === 'primary') ?? items[0];
        const addons = items
          .filter((i: any) => i !== primary)
          .sort((a: any, b: any) => (Number(a?.sort_order ?? 0) - Number(b?.sort_order ?? 0)));
        return buildPurchaseCompositionTitle({
          primary: { product_name: primary?.product_name, tariff_name: primary?.tariff_name },
          addons: addons.map((a: any) => ({ product_name: a?.product_name })),
        });
      })(),
      unit: "доступ",
      quantity: 1,
      unit_price: composableQuote.total,
      amount: composableQuote.total,
      currency: composableQuote.currency,
      line_items: composableQuote.items,
      subtotal: composableQuote.subtotal,
      adjustment_amount: composableQuote.adjustment_amount,
      adjustment_reason: composableQuote.adjustment_reason,
      _provenance: {
        customer_legal_details_id: ld.id,
        source: "invoice_checkout",
        service_name_source: "composable_checkout",
      },
    },
  };
  if (routingSnapshot) orderMeta.crm_routing_snapshot = routingSnapshot;

  const orderInsert: Record<string, unknown> = {
    order_number: orderNumber,
    profile_id: profile.id,
    user_id: user.id,
    product_id: product.id,
    tariff_id: tariff.id,
    offer_id: offer.id,
    base_price: composableQuote.subtotal,
    final_price: composableQuote.total,
    currency: composableQuote.currency || product.currency || "BYN",
    status: "pending",
    paid_amount: 0,
    payer_type: payerType,
    customer_email: profile.email,
    reconcile_source: "invoice_checkout",
    meta: orderMeta,
    ...(zg27InvoiceAccess ? { purchase_snapshot: {
      course_access: { kind: "fixed_exclusive_end", timezone: "Europe/Minsk", end_exclusive: zg27InvoiceAccess.access_end_exclusive },
      planned_access_end_at: zg27InvoiceAccess.access_end_exclusive,
    } } : {}),
  };
  if (routingSnapshot) {
    orderInsert.pipeline_id = routingSnapshot.pipeline_id;
    orderInsert.pipeline_stage_id = routingSnapshot.stage_on_pending;
  }

  const checkoutClaim = await claimPendingPurchase(admin, orderInsert, 'invoice', 'bank');
  if (checkoutClaim.reusedResult) return json(checkoutClaim.reusedResult);
  const newOrder = checkoutClaim.order;
  invoiceNumber = (newOrder.meta?.invoice_number as string) || newOrder.order_number;

  let orderGroupId: string | null = null;
  if (composableQuote.items.length > 1 || composableQuote.adjustment_amount !== 0) {
    try {
      orderGroupId = await materializeComposableOrderGroup(admin, {
        primaryOrderId: newOrder.id,
        quote: composableQuote,
        source: "invoice_checkout",
        idempotencyKey: `invoice:${newOrder.id}`,
      });
    } catch (error) {
      await admin.from("orders_v2").update({
        status: "failed",
        meta: {
          ...orderMeta,
          composable_materialization_error: (error as Error).message,
          manual_review_required: true,
        },
      }).eq("id", newOrder.id);
      await finishCheckoutAttempt(admin, checkoutClaim.attemptId, 'failed', {success:false,error:'composable_order_materialization_failed'});
      return json({ error: "composable_order_materialization_failed" }, 500);
    }
  }

  // 7. Аудит.
  await admin.from("audit_logs").insert({
    actor_user_id: user.id,
    actor_type: "user",
    action: "invoice_checkout.order_created",
    meta: {
      order_id: newOrder.id,
      order_number: newOrder.order_number,
      invoice_number: invoiceNumber,
      offer_id: offer.id,
      product_id: product.id,
      legal_details_id: ld.id,
      payer_type: payerType,
      order_group_id: orderGroupId,
      quote_total: composableQuote.total,
      quote_items_count: composableQuote.items.length,
      routing_ok: routing.ok,
      routing_reason: routing.ok ? null : (routing as any).reason,
    },
  });

  // 8. PDF счёта — strict с флагом pre_payment_invoice.
  let pdfUrl: string | null = null;
  let documentId: string | null = null;
  try {
    const strictResp = await fetch(
      `${url}/functions/v1/canonical-document-generate-strict`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: authHeader,
          apikey: anon,
        },
        body: JSON.stringify({
          order_id: newOrder.id,
          mode: "generate",
          pre_payment_invoice: true,
        }),
      },
    );
    const strictJson = await strictResp.json().catch(() => ({}));
    if (strictResp.ok) {
      pdfUrl = strictJson.pdf_url ?? strictJson.file_url ?? strictJson.download_url ?? null;
      documentId = strictJson.document_id ?? null;
    } else {
      console.error("[invoice-checkout-issue] strict failed", strictResp.status, strictJson);
      await admin.from("audit_logs").insert({
        actor_user_id: user.id,
        actor_type: "user",
        action: "invoice_checkout.document_generate_failed",
        meta: {
          order_id: newOrder.id,
          status: strictResp.status,
          response: strictJson,
        },
      });
    }
  } catch (e) {
    console.error("[invoice-checkout-issue] strict exception", e);
  }

  // Достаём document_number из ai_generated_documents (это реальный номер счёта,
  // например 0407/4 — отличается от orderNumber ORD-26-00254).
  let documentNumber: string | null = null;
  let documentIssuedAt: string | null = null;
  if (documentId) {
    const { data: docRow } = await admin
      .from("ai_generated_documents")
      .select("document_number, created_at")
      .eq("id", documentId)
      .maybeSingle();
    documentNumber = docRow?.document_number ?? null;
    documentIssuedAt = docRow?.created_at ?? null;
  }


  // 9. Отправка счёта на email/telegram — через canonical-document-send.
  // Fire-and-forget: SMTP-отправка PDF-вложения может тянуться до 2 минут
  // (Yandex тайм-аут после DATA), что раньше подвешивало диалог «Выписываем
  // счёт…». Клиенту важен только факт формирования счёта; результат отправки
  // писем/Telegram фиксируется в audit_logs асинхронно.
  if (documentId) {
    const sendPromise = (async () => {
      try {
        const sendResp = await fetch(
          `${url}/functions/v1/canonical-document-send`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: authHeader,
              apikey: anon,
            },
            body: JSON.stringify({
              document_id: documentId,
              send_email: true,
              send_telegram: true,
            }),
          },
        );
        const sendJson = await sendResp.json().catch(() => ({}));
        if (!sendResp.ok) {
          console.error("[invoice-checkout-issue] send failed", sendResp.status, sendJson);
          await admin.from("audit_logs").insert({
            actor_user_id: user.id,
            actor_type: "user",
            action: "invoice_checkout.document_send_failed",
            meta: { order_id: newOrder.id, document_id: documentId, status: sendResp.status, response: sendJson },
          });
        } else {
          await admin.from("audit_logs").insert({
            actor_user_id: user.id,
            actor_type: "user",
            action: "invoice_checkout.document_send_completed",
            meta: { order_id: newOrder.id, document_id: documentId, results: sendJson?.results ?? null },
          });
        }
      } catch (e) {
        console.error("[invoice-checkout-issue] send exception", e);
      }
    })();
    // @ts-ignore — EdgeRuntime доступен в Deno Deploy / Supabase Edge Runtime.
    if (typeof EdgeRuntime !== "undefined" && (EdgeRuntime as any)?.waitUntil) {
      // @ts-ignore
      (EdgeRuntime as any).waitUntil(sendPromise);
    }
    // Иначе просто не ждём — ответ уходит клиенту сразу.
  }

  // Email/Telegram отправляются в фоне. В ответе помечаем как «в процессе»,
  // клиент показывает нейтральный текст без обещания доставки.
  const emailSent = false;
  const telegramSent = false;


  const readyResult = {
    success: true,
    order_id: newOrder.id,
    order_group_id: orderGroupId,
    order_number: newOrder.order_number,
    invoice_number: invoiceNumber,
    document_id: documentId,
    document_number: documentNumber,
    document_issued_at: documentIssuedAt,
    pdf_url: pdfUrl,
    email_sent: emailSent,
    telegram_sent: telegramSent,
  };
  await finishCheckoutAttempt(admin, checkoutClaim.attemptId, documentId ? 'ready' : 'failed', readyResult);
  return json(readyResult);
})(req);
});
