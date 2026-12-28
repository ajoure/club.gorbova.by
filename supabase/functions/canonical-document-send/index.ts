import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
// ============================================================================
// canonical-document-send
// ----------------------------------------------------------------------------
// Канонический отправитель уже сгенерированных документов (ai_generated_documents).
//
// КОНТРАКТ:
//   - Вход: { document_id, send_email?: boolean, send_telegram?: boolean,
//             send_docx?: boolean }
//   - Никаких bucket/file_path от клиента — только document_id из БД.
//   - JWT: пользователь может работать только со своими документами.
//     super_admin / admin / accountant — со всеми (через has_role_v2).
//     Исключение — service-role вызов external-document-form после его
//     собственных проверок токена, доступа и принадлежности submission.
//   - НЕ создаёт новые документы и НЕ расходует номер. Если документа нет —
//     возвращает 404 (клиент должен сначала вызвать canonical-document-generate-strict).
//   - Email: через send-email с PDF attachment (multipart/mixed).
//   - Telegram: sendDocument (multipart/form-data, PDF файлом), НЕ sendMessage.
//   - Audit: пишет document.sent.email / document.sent.telegram / document.send_failed.
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.0";
import { renderBrandedEmail, type BrandedEmailSection } from "../_shared/branded-email-shell.ts";
import { getCallerUserId } from "../_shared/caller-user.ts";


const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface SendRequest {
  document_id: string;
  send_email?: boolean;
  send_telegram?: boolean;
  /** PDF можно отключить, когда владельцу нужен только DOCX. */
  send_pdf?: boolean;
  /** Добавить исходный DOCX, если он сохранён каноническим генератором. */
  send_docx?: boolean;
  /** Только для доверенного вызова external-document-form. */
  external_submission_id?: string;
  /** Опциональный override email-получателя — иначе берём из profile.email */
  to_email?: string;
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function isElevated(supabase: any, userId: string): Promise<boolean> {
  const elevatedRoles = ["super_admin", "admin", "accountant"];
  for (const role of elevatedRoles) {
    const { data } = await supabase.rpc("has_role_v2", {
      _user_id: userId,
      _role_code: role,
    });
    if (data === true) return true;
  }
  return false;
}

// ============================================================================
// Telegram sendDocument (multipart/form-data)
// ============================================================================
type TelegramBotResolution = {
  id: string;
  token: string;
  username: string | null;
  name: string | null;
  source: "profile_link" | "primary";
};

type TelegramSendResult = {
  ok: boolean;
  httpStatus: number | null;
  error?: string;
  messageId?: number;
  chatId?: string;
  chatType?: string | null;
};

async function tgResolveBot(
  supabase: any,
  linkedBotId?: string | null,
): Promise<TelegramBotResolution | null> {
  if (linkedBotId) {
    const { data: linkedBot } = await supabase
      .from("telegram_bots")
      .select("id, bot_token_encrypted, bot_username, bot_name")
      .eq("id", linkedBotId)
      .eq("status", "active")
      .maybeSingle();
    if (linkedBot?.bot_token_encrypted) {
      return {
        id: linkedBot.id,
        token: linkedBot.bot_token_encrypted,
        username: linkedBot.bot_username ?? null,
        name: linkedBot.bot_name ?? null,
        source: "profile_link",
      };
    }
  }

  const { data: primaryBot } = await supabase
    .from("telegram_bots")
    .select("id, bot_token_encrypted, bot_username, bot_name")
    .eq("is_primary", true)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!primaryBot?.bot_token_encrypted) return null;
  return {
    id: primaryBot.id,
    token: primaryBot.bot_token_encrypted,
    username: primaryBot.bot_username ?? null,
    name: primaryBot.bot_name ?? null,
    source: "primary",
  };
}

async function tgSendDocument(
  botToken: string,
  chatId: string | number,
  fileBytes: Uint8Array,
  filename: string,
  caption: string,
  mime = "application/pdf",
): Promise<TelegramSendResult> {
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
    const documentBuffer = new Uint8Array(fileBytes).buffer;
    form.append(
      "document",
      new Blob([documentBuffer], { type: mime }),
      filename,
    );
    const url = `https://api.telegram.org/bot${botToken}/sendDocument`;
    const resp = await fetch(url, { method: "POST", body: form });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.ok) {
      return {
        ok: false,
        httpStatus: resp.status,
        error: data?.description || `HTTP ${resp.status}`,
      };
    }
    const messageId = Number(data?.result?.message_id);
    const providerChatId = data?.result?.chat?.id;
    if (!Number.isFinite(messageId) || providerChatId == null) {
      return {
        ok: false,
        httpStatus: resp.status,
        error: "telegram_response_missing_delivery_evidence",
      };
    }
    return {
      ok: true,
      httpStatus: resp.status,
      messageId,
      chatId: String(providerChatId),
      chatType: typeof data?.result?.chat?.type === "string" ? data.result.chat.type : null,
    };
  } catch (e) {
    return {
      ok: false,
      httpStatus: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function mirrorTelegramDocument(
  admin: any,
  args: {
    userId: string;
    telegramUserId: string | number;
    bot: TelegramBotResolution;
    sendResult: TelegramSendResult;
    caption: string;
    documentId: string;
    documentNumber: string | null;
    contextType: string | null;
    contextId: string | null;
    filename: string;
  },
): Promise<{ ok: boolean; error?: string }> {
  if (!args.sendResult.messageId) {
    return { ok: false, error: "telegram_message_id_missing" };
  }

  const { data: existing, error: existingError } = await admin
    .from("telegram_messages")
    .select("id")
    .eq("user_id", args.userId)
    .eq("bot_id", args.bot.id)
    .eq("telegram_user_id", args.telegramUserId)
    .eq("message_id", args.sendResult.messageId)
    .eq("transport", "bot")
    .limit(1)
    .maybeSingle();
  if (existingError) return { ok: false, error: existingError.message };
  if (existing?.id) return { ok: true };

  const { error: insertError } = await admin.from("telegram_messages").insert({
    user_id: args.userId,
    telegram_user_id: args.telegramUserId,
    bot_id: args.bot.id,
    direction: "outgoing",
    message_text: args.caption || null,
    message_id: args.sendResult.messageId,
    status: "sent",
    transport: "bot",
    message_origin: "bot_automation",
    meta: {
      source: "canonical_document_send",
      automated: true,
      file_type: "document",
      file_name: args.filename,
      document_id: args.documentId,
      document_number: args.documentNumber,
      context_type: args.contextType,
      context_id: args.contextId,
      provider_chat_type: args.sendResult.chatType ?? null,
      bot_resolution: args.bot.source,
    },
  });
  return insertError ? { ok: false, error: insertError.message } : { ok: true };
}

// ============================================================================
// Audit helper — audit_logs схема: (actor_user_id, action, entity_type,
// entity_id, meta). Раньше здесь были event_type / user_id / payload — они
// не существовали в таблице, и все insert-ы падали в try/catch без следа.
// ============================================================================
async function writeAudit(
  supabase: any,
  action: string,
  document_id: string,
  user_id: string | null,
  meta: Record<string, unknown>,
) {
  try {
    await supabase.from("audit_logs").insert({
      actor_user_id: user_id,
      actor_type: user_id ? "user" : "system",
      action,
      entity_type: "ai_generated_document",
      entity_id: document_id,
      meta,
    });
  } catch (e) {
    console.error("[audit] failed", e);
  }
}

// ---------------------------------------------------------------------------
// persistDelivery — записывает финальный статус попытки доставки одного
// канала в ai_generated_documents.meta.delivery.{email|telegram}. Этот путь
// читает invoice-delivery-status; polling на клиенте использует его как
// единственный source of truth.
// ---------------------------------------------------------------------------
type DeliveryStatus = "sent" | "error" | "not_linked" | "no_recipient";
async function persistDelivery(
  admin: any,
  docId: string,
  currentMeta: Record<string, unknown> | null,
  channel: "email" | "telegram",
  patch: {
    status: DeliveryStatus;
    error?: string | null;
    recipient?: string | null;
    provider?: Record<string, unknown>;
  },
) {
  const nowIso = new Date().toISOString();
  const prev = (currentMeta || {}) as Record<string, unknown>;
  const prevDelivery = ((prev.delivery as any) || {}) as Record<string, unknown>;
  const nextMeta: Record<string, unknown> = {
    ...prev,
    delivery: {
      ...prevDelivery,
      [channel]: {
        status: patch.status,
        at: nowIso,
        error: patch.error ?? null,
        recipient: patch.recipient ?? null,
        ...(patch.provider ?? {}),
      },
    },
  };
  // Сохраняем прежние sent_to_email/sent_to_telegram/sent_at для обратной
  // совместимости с существующим UI (историческая метаданность).
  if (patch.status === "sent") {
    if (channel === "email" && patch.recipient) {
      nextMeta.sent_to_email = patch.recipient;
    }
    if (channel === "telegram" && patch.recipient) {
      nextMeta.sent_to_telegram = String(patch.recipient);
    }
    nextMeta.sent_at = nowIso;
  }
  try {
    await admin
      .from("ai_generated_documents")
      .update({ meta: nextMeta })
      .eq("id", docId);
  } catch (e) {
    console.error("[persistDelivery] failed", e);
  }
  // Мутируем локальный currentMeta так, чтобы последующие вызовы в том же
  // handler видели свежее состояние (email → telegram).
  if (currentMeta) {
    (currentMeta as any).delivery = (nextMeta as any).delivery;
  }
  return nextMeta;
}

// ============================================================================
// Main
// ============================================================================
Deno.serve(async (req) => {
if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
return withAdminMfaGate(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  try {
    const body = (await req.json().catch(() => null)) as SendRequest | null;
    if (!body?.document_id || typeof body.document_id !== "string") {
      return json(400, { error: "invalid_document_id" });
    }
    if (!body.send_email && !body.send_telegram) {
      return json(400, { error: "no_action_requested" });
    }

    const trustedExternal =
      req.headers.get("x-internal-call") === "external-document-form" &&
      req.headers.get("Authorization") === `Bearer ${SERVICE_ROLE_KEY}`;
    const userId = trustedExternal
      ? null
      : await getCallerUserId(req, "canonical-document-send");
    if (!userId && !trustedExternal) return json(401, { error: "unauthorized" });

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });

    // ---- Load document + verify ownership -----------------------------------
    const { data: doc, error: docErr } = await admin
      .from("ai_generated_documents")
      .select(
        "id, profile_id, file_path, file_name, file_mime, storage_bucket, status, deleted_at, document_number, context_type, context_id, title, snapshot, meta",
      )
      .eq("id", body.document_id)
      .maybeSingle();

    if (docErr) return json(500, { error: "db_error", detail: docErr.message });
    if (!doc || doc.deleted_at) return json(404, { error: "document_not_found" });
    const isReadyStatus = doc.status === "generated" || doc.status === "success";
    if (!isReadyStatus || !doc.file_path) {
      return json(409, { error: "document_not_ready" });
    }

    // Owner check (or elevated role)
    const elevated = userId ? await isElevated(admin, userId) : false;
    if (!trustedExternal && !elevated) {
      const { data: profile } = await admin
        .from("profiles")
        .select("id, user_id, email, telegram_user_id, full_name")
        .eq("id", doc.profile_id)
        .maybeSingle();
      if (!profile || profile.user_id !== userId) {
        return json(403, { error: "forbidden" });
      }
    }

    // Reload profile data (always — нужен email и tg_id, кем бы ни был caller)
    const { data: docProfile } = await admin
      .from("profiles")
      .select("id, user_id, email, telegram_user_id, telegram_link_bot_id, telegram_link_status, full_name")
      .eq("id", doc.profile_id)
      .maybeSingle();
    const deliveryMeta =
      doc.meta && typeof doc.meta === "object"
        ? (doc.meta as Record<string, unknown>)
        : {};

    // ---- Payment guard ------------------------------------------------------
    // По умолчанию: документы доступны только по оплаченным order'ам.
    // Исключение — invoice-only счёт ЮЛ/ИП (checkout_kind='invoice',
    // awaits_payment=true, payer_type in legal_entity/entrepreneur):
    // сам счёт на оплату по определению выписывается ДО оплаты, и его
    // разрешено отправить на email/telegram плательщика.
    // Физлица без оплаты — по-прежнему заблокированы.
    let isPrePaymentInvoice = false;
    let orderCreatedAt: string | null = null;
    let orderInfo: {
      final_price: number | null;
      currency: string | null;
      product_name: string | null;
      tariff_name: string | null;
    } = { final_price: null, currency: null, product_name: null, tariff_name: null };
    if (doc.context_type === "order" && doc.context_id) {
      const { data: order } = await admin
        .from("orders_v2")
        .select(
          "id, status, customer_email, payer_type, meta, created_at, final_price, currency, product_id, tariff_id, payments_v2(status)",
        )
        .eq("id", doc.context_id)
        .maybeSingle();
      const hasPayment =
        order?.status === "paid" &&
        Array.isArray(order?.payments_v2) &&
        order.payments_v2.some((p: any) => String(p.status).toLowerCase() === "succeeded");
      const orderMeta = (order?.meta ?? {}) as Record<string, unknown>;
      isPrePaymentInvoice =
        !hasPayment &&
        orderMeta?.checkout_kind === "invoice" &&
        orderMeta?.awaits_payment === true &&
        (order?.payer_type === "legal_entity" || order?.payer_type === "entrepreneur");
      orderCreatedAt = (order?.created_at as string) ?? null;
      orderInfo.final_price = order?.final_price ?? null;
      orderInfo.currency = order?.currency ?? null;
      if (order?.product_id) {
        const { data: prod } = await admin
          .from("products_v2")
          .select("public_title, name")
          .eq("id", order.product_id)
          .maybeSingle();
        orderInfo.product_name = prod?.public_title || prod?.name || null;
      }
      if (order?.tariff_id) {
        const { data: tar } = await admin
          .from("tariffs")
          .select("name, public_title")
          .eq("id", order.tariff_id)
          .maybeSingle();
        orderInfo.tariff_name = (tar as any)?.public_title || tar?.name || null;
      }
      if (!hasPayment && !isPrePaymentInvoice) {
        await writeAudit(admin, "document.send_blocked_no_payment", doc.id, userId, {
          context_id: doc.context_id,
          payer_type: order?.payer_type ?? null,
        });
        return json(422, { error: "no_paid_payment" });
      }
      if (isPrePaymentInvoice) {
        await writeAudit(admin, "document.send_pre_payment_invoice", doc.id, userId, {
          context_id: doc.context_id,
          payer_type: order?.payer_type,
        });
      }
    }

    /** «Оплата по счёту №X от DD.MM.YYYY» — только для pre-payment invoice.
     *  Ту же строку возвращаем в JSON (payment_purpose), чтобы UI/Telegram/email
     *  использовали ОДИН источник, без расхождений в дате. */
    const paymentPurposeText: string | null = (() => {
      if (!isPrePaymentInvoice || !doc.document_number) return null;
      const d = orderCreatedAt ? new Date(orderCreatedAt) : new Date();
      const dd = String(d.getDate()).padStart(2, "0");
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const yy = d.getFullYear();
      return `Оплата по счёту №${doc.document_number} от ${dd}.${mm}.${yy}`;
    })();


    // ---- Download PDF from storage -----------------------------------------
    const bucket = doc.storage_bucket || "documents";
    const { data: blob, error: dlErr } = await admin.storage
      .from(bucket)
      .download(doc.file_path);
    if (dlErr || !blob) {
      return json(500, { error: "file_download_failed", detail: dlErr?.message });
    }
    const pdfBytes = new Uint8Array(await blob.arrayBuffer());
    // PATCH-B: filename берём из ai_generated_documents.file_name; всегда .pdf
    // (email + Telegram отправляют только PDF). Кириллица допустима — MIME header
    // RFC 2047 в send-email; Telegram sendDocument multipart принимает UTF-8.
    const baseName = (doc.file_name || `${doc.document_number || "document"}.pdf`).replace(/\.docx$/i, "");
    const filename = baseName.toLowerCase().endsWith(".pdf") ? baseName : `${baseName}.pdf`;
    type DeliveryFile = { bytes: Uint8Array; filename: string; mime: string };
    const extraFiles: DeliveryFile[] = [];

    // DOCX — вторичный артефакт штатного генератора, а не путь из браузера.
    const docxPath = (doc.meta as any)?.docx_storage_path as string | undefined;
    if (body.send_docx && docxPath) {
      const { data: docxBlob, error: docxErr } = await admin.storage.from(bucket).download(docxPath);
      if (!docxErr && docxBlob) {
        extraFiles.push({
          bytes: new Uint8Array(await docxBlob.arrayBuffer()),
          filename: String((doc.meta as any)?.docx_file_name || filename.replace(/\.pdf$/i, ".docx")),
          mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        });
      }
    }

    // Файлы подтверждения доступны только по доверенному пути публичной
    // анкеты. Перед скачиванием сверяем владельца и связь с этим документом.
    if (trustedExternal && body.external_submission_id) {
      const { data: submission } = await admin
        .from("document_package_external_submissions")
        .select("owner_profile_id, generated_document_ids")
        .eq("id", body.external_submission_id)
        .maybeSingle();
      const generatedIds = Array.isArray(submission?.generated_document_ids)
        ? submission.generated_document_ids
        : [];
      if (submission?.owner_profile_id === doc.profile_id && generatedIds.includes(doc.id)) {
        const { data: uploaded } = await admin
          .from("document_package_external_submission_attachments")
          .select("storage_path, file_name, mime_type")
          .eq("submission_id", body.external_submission_id)
          .order("created_at");
        for (const upload of uploaded ?? []) {
          const { data: attachmentBlob, error: attachmentErr } = await admin.storage
            .from("document-external-attachments")
            .download(upload.storage_path);
          if (!attachmentErr && attachmentBlob) {
            extraFiles.push({
              bytes: new Uint8Array(await attachmentBlob.arrayBuffer()),
              filename: upload.file_name,
              mime: upload.mime_type || "application/octet-stream",
            });
          }
        }
      }
    }

    // ---- Send Email ---------------------------------------------------------
    const results: {
      email_sent: boolean;
      email_error: string | null;
      telegram_sent: boolean;
      telegram_error: string | null;
      telegram_provider_message_id: number | null;
      telegram_mirror_error: string | null;
    } = {
      email_sent: false,
      email_error: null,
      telegram_sent: false,
      telegram_error: null,
      telegram_provider_message_id: null,
      telegram_mirror_error: null,
    };

    if (body.send_email) {
      const recipientEmail =
        body.to_email?.trim() || docProfile?.email?.trim() || null;
      if (!recipientEmail) {
        results.email_error = "no_recipient_email";
      } else {
        try {
          // Заголовок письма = имя файла без .pdf (например
          // «Счет-акт- АЖУР инкам - АЖУР инкам № 0407/4 от 04.07.2026»).
          const displayTitle = filename.replace(/\.pdf$/i, "");
          const subj = displayTitle;

          const greetingName = docProfile?.full_name?.trim();
          const greeting = greetingName
            ? `Здравствуйте, ${escapeHtml(greetingName)}!`
            : "Здравствуйте!";

          const productLine = orderInfo.product_name
            ? `Продукт: <b>${escapeHtml(orderInfo.product_name)}</b>${
                orderInfo.tariff_name ? ` · тариф «${escapeHtml(orderInfo.tariff_name)}»` : ""
              }`
            : null;
          const amountLine =
            orderInfo.final_price != null
              ? `Сумма к оплате: <b>${formatAmount(orderInfo.final_price)} ${escapeHtml(orderInfo.currency || "BYN")}</b>`
              : null;
          const numberLine = doc.document_number
            ? `Номер счёта: <b>${escapeHtml(doc.document_number)}</b>`
            : null;

          const sections: BrandedEmailSection[] = [
            {
              paragraphs: [
                "Счёт сформирован и прикреплён к письму в формате PDF. Оплатить его можно любым удобным способом через ваш банк.",
              ],
            },
          ];
          const summaryParas = [numberLine, productLine, amountLine].filter(Boolean) as string[];
          if (summaryParas.length) {
            sections.push({ heading: "Детали счёта", paragraphs: summaryParas });
          }
          if (paymentPurposeText) {
            sections.push({
              callout: {
                label: "При оплате укажите назначение платежа",
                text: escapeHtml(paymentPurposeText),
                note: "Скопируйте эту строку в поле «Назначение платежа» вашего банка — так платёж будет автоматически сопоставлен со счётом.",
              },
            });
          }

          const html = renderBrandedEmail({
            preheader: paymentPurposeText
              ? escapeHtml(paymentPurposeText)
              : escapeHtml(displayTitle),
            title: escapeHtml(displayTitle),
            greeting,
            sections,
            signature:
              "С уважением,<br/>команда Gorbova Club<br/><span style=\"color:#94a3b8\">Это письмо отправлено автоматически. Если у вас есть вопросы — просто ответьте на него.</span>",
          });

          const textParts = [
            displayTitle,
            greetingName ? `Здравствуйте, ${greetingName}!` : "Здравствуйте!",
            "Счёт сформирован и прикреплён во вложении (PDF).",
          ];
          if (doc.document_number) textParts.push(`Номер счёта: ${doc.document_number}`);
          if (orderInfo.product_name) {
            textParts.push(
              `Продукт: ${orderInfo.product_name}${orderInfo.tariff_name ? ` — тариф «${orderInfo.tariff_name}»` : ""}`,
            );
          }
          if (orderInfo.final_price != null) {
            textParts.push(`Сумма: ${formatAmount(orderInfo.final_price)} ${orderInfo.currency || "BYN"}`);
          }
          if (paymentPurposeText) {
            textParts.push("");
            textParts.push("При оплате в назначении платежа укажите:");
            textParts.push(paymentPurposeText);
          }
          const text = textParts.join("\n");

          const emailAttachments = [
            ...(body.send_pdf !== false
              ? [{ filename, content_base64: uint8ToBase64(pdfBytes), mime: "application/pdf" }]
              : []),
            ...extraFiles.map((file) => ({
              filename: file.filename,
              content_base64: uint8ToBase64(file.bytes),
              mime: file.mime,
            })),
          ];
          const { error: emailErr } = await admin.functions.invoke("send-email", {
            body: {
              to: recipientEmail,
              subject: subj,
              html,
              text,
              attachments: emailAttachments,
              context: {
                profile_id: doc.profile_id,
                event_type: "document_sent",
                meta: { document_id: doc.id, document_number: doc.document_number },
              },
            },
          });
          if (emailErr) {
            results.email_error = emailErr.message || "email_send_failed";
          } else {
            results.email_sent = true;
          }
        } catch (e) {
          results.email_error = e instanceof Error ? e.message : "email_exception";
        }
      }
      // Persist per-channel delivery state (source of truth for
      // invoice-delivery-status). Разные исходы:
      //  - нет email в профиле и не передан override      → no_recipient
      //  - send-email вернул ошибку / бросил исключение   → error
      //  - успех                                          → sent
      if (results.email_sent) {
        await persistDelivery(admin, doc.id, deliveryMeta, "email", {
          status: "sent",
          recipient: body.to_email?.trim() || docProfile?.email?.trim() || null,
        });
      } else if (results.email_error === "no_recipient_email") {
        await persistDelivery(admin, doc.id, deliveryMeta, "email", {
          status: "no_recipient",
        });
      } else {
        await persistDelivery(admin, doc.id, deliveryMeta, "email", {
          status: "error",
          error: results.email_error,
        });
      }
      await writeAudit(
        admin,
        results.email_sent ? "document.sent.email" : "document.send_failed",
        doc.id,
        userId,
        { channel: "email", error: results.email_error },
      );
    }


    // ---- Send Telegram ------------------------------------------------------
    if (body.send_telegram) {
      const chatId = docProfile?.telegram_user_id;
      let resolvedBot: TelegramBotResolution | null = null;
      let providerProof: TelegramSendResult | null = null;
      let telegramCaption = "";
      const existingTelegramDelivery =
        ((deliveryMeta.delivery as Record<string, unknown> | undefined)?.telegram as
          | Record<string, unknown>
          | undefined) ?? null;
      const existingMessageId = Number(existingTelegramDelivery?.provider_message_id);
      const hasExistingProviderProof =
        existingTelegramDelivery?.status === "sent" &&
        Number.isFinite(existingMessageId) &&
        existingMessageId > 0 &&
        typeof existingTelegramDelivery?.provider_chat_id === "string" &&
        typeof existingTelegramDelivery?.bot_id === "string";

      if (hasExistingProviderProof) {
        providerProof = {
          ok: true,
          httpStatus: Number(existingTelegramDelivery?.provider_http_status) || 200,
          messageId: existingMessageId,
          chatId: String(existingTelegramDelivery?.provider_chat_id),
          chatType:
            typeof existingTelegramDelivery?.provider_chat_type === "string"
              ? existingTelegramDelivery.provider_chat_type
              : null,
        };
        resolvedBot = {
          id: String(existingTelegramDelivery?.bot_id),
          token: "",
          username:
            typeof existingTelegramDelivery?.bot_username === "string"
              ? existingTelegramDelivery.bot_username
              : null,
          name: null,
          source:
            existingTelegramDelivery?.bot_resolution === "profile_link"
              ? "profile_link"
              : "primary",
        };
        results.telegram_sent = true;
        results.telegram_provider_message_id = existingMessageId;
        results.telegram_mirror_error =
          existingTelegramDelivery?.mirror_status === "error"
            ? String(existingTelegramDelivery?.mirror_error || "telegram_mirror_failed")
            : null;
      } else if (!chatId) {
        results.telegram_error = "telegram_not_linked";
      } else {
        try {
          resolvedBot = await tgResolveBot(admin, docProfile?.telegram_link_bot_id);
          if (!resolvedBot) {
            results.telegram_error = "bot_not_configured";
          } else {
            const captionTitle = escapeHtml(filename.replace(/\.pdf$/i, ""));
            const captionLines: string[] = [`📄 <b>${captionTitle}</b>`];
            if (orderInfo.product_name) {
              captionLines.push(
                `Продукт: ${escapeHtml(orderInfo.product_name)}${orderInfo.tariff_name ? ` · ${escapeHtml(orderInfo.tariff_name)}` : ""}`,
              );
            }
            if (orderInfo.final_price != null) {
              captionLines.push(
                `Сумма: <b>${formatAmount(orderInfo.final_price)} ${escapeHtml(orderInfo.currency || "BYN")}</b>`,
              );
            }
            if (paymentPurposeText) {
              captionLines.push("");
              captionLines.push("<b>При оплате укажите назначение платежа:</b>");
              captionLines.push(`<code>${escapeHtml(paymentPurposeText)}</code>`);
            }
            telegramCaption = captionLines.join("\n");

            const sentDocuments: Array<{
              result: TelegramSendResult;
              caption: string;
              filename: string;
            }> = [];
            if (body.send_pdf !== false) {
              const primary = await tgSendDocument(
                resolvedBot.token,
                chatId,
                pdfBytes,
                filename,
                telegramCaption,
              );
              if (!primary.ok) {
                results.telegram_error = primary.error || "telegram_send_failed";
              } else {
                providerProof = primary;
                sentDocuments.push({
                  result: primary,
                  caption: telegramCaptionForCrm(telegramCaption),
                  filename,
                });
              }
            }

            if (!results.telegram_error) {
              for (const file of extraFiles) {
                const extra = await tgSendDocument(
                  resolvedBot.token,
                  chatId,
                  file.bytes,
                  file.filename,
                  "",
                  file.mime,
                );
                if (!extra.ok) {
                  throw new Error(extra.error || "telegram_attachment_send_failed");
                }
                providerProof ??= extra;
                sentDocuments.push({ result: extra, caption: "", filename: file.filename });
              }

              if (sentDocuments.length === 0 || !providerProof?.messageId) {
                results.telegram_error = "no_telegram_document_requested";
              } else {
                results.telegram_provider_message_id = providerProof.messageId;
                const mirrorUserId = docProfile?.user_id || docProfile?.id;
                if (!mirrorUserId) {
                  results.telegram_mirror_error = "telegram_mirror_user_missing";
                } else {
                  for (const sentDocument of sentDocuments) {
                    const mirror = await mirrorTelegramDocument(admin, {
                      userId: mirrorUserId,
                      telegramUserId: sentDocument.result.chatId || chatId,
                      bot: resolvedBot,
                      sendResult: sentDocument.result,
                      caption: sentDocument.caption,
                      documentId: doc.id,
                      documentNumber: doc.document_number ?? null,
                      contextType: doc.context_type ?? null,
                      contextId: doc.context_id ?? null,
                      filename: sentDocument.filename,
                    });
                    if (!mirror.ok) {
                      results.telegram_mirror_error =
                        mirror.error || "telegram_mirror_failed";
                      break;
                    }
                  }
                }
                results.telegram_sent = true;
              }
            }
          }
        } catch (e) {
          results.telegram_error = e instanceof Error ? e.message : "telegram_exception";
        }
      }
      // Persist per-channel delivery state.
      //  - у профиля нет telegram_user_id                → not_linked
      //  - sendDocument вернул ошибку / исключение       → error
      //  - успех                                         → sent
      const tgChatId = docProfile?.telegram_user_id;
      if (results.telegram_sent) {
        await persistDelivery(admin, doc.id, deliveryMeta, "telegram", {
          status: "sent",
          recipient: tgChatId ? String(tgChatId) : null,
          provider: {
            provider_message_id: providerProof?.messageId ?? null,
            provider_chat_id: providerProof?.chatId ?? null,
            provider_chat_type: providerProof?.chatType ?? null,
            provider_http_status: providerProof?.httpStatus ?? null,
            bot_id: resolvedBot?.id ?? null,
            bot_username: resolvedBot?.username ?? null,
            bot_resolution: resolvedBot?.source ?? null,
            mirror_status: results.telegram_mirror_error ? "error" : "stored",
            mirror_error: results.telegram_mirror_error,
          },
        });
      } else if (results.telegram_error === "telegram_not_linked") {
        await persistDelivery(admin, doc.id, deliveryMeta, "telegram", {
          status: "not_linked",
        });
      } else {
        await persistDelivery(admin, doc.id, deliveryMeta, "telegram", {
          status: "error",
          error: results.telegram_error,
          provider: {
            provider_http_status: providerProof?.httpStatus ?? null,
            bot_id: resolvedBot?.id ?? null,
            bot_username: resolvedBot?.username ?? null,
            bot_resolution: resolvedBot?.source ?? null,
          },
        });
      }
      await writeAudit(
        admin,
        results.telegram_sent ? "document.sent.telegram" : "document.send_failed",
        doc.id,
        userId,
        {
          channel: "telegram",
          error: results.telegram_error,
          provider_message_id: results.telegram_provider_message_id,
          provider_http_status: providerProof?.httpStatus ?? null,
          bot_id: resolvedBot?.id ?? null,
          bot_resolution: resolvedBot?.source ?? null,
          mirror_error: results.telegram_mirror_error,
        },
      );
    }

    return json(200, {
      success: results.email_sent || results.telegram_sent,
      results,
      document_id: doc.id,
      document_number: doc.document_number,
      payment_purpose: paymentPurposeText,
    });

  } catch (e) {
    console.error("[canonical-document-send] fatal", e);
    return json(500, { error: "internal_error", detail: e instanceof Error ? e.message : String(e) });
  }
})(req);
});

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatAmount(v: number | string): string {
  const n = typeof v === "number" ? v : Number(v);
  if (!isFinite(n)) return String(v);
  return n.toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function telegramCaptionForCrm(caption: string): string {
  return caption
    .replace(/<\/?(?:b|code)>/gi, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function uint8ToBase64(bytes: Uint8Array): string {
  // chunk-friendly conversion (avoid stack overflows on large PDFs)
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
