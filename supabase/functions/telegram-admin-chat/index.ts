import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
// @ts-nocheck
import { assertSupportAction } from "./supportScope.ts";
import { createSupportSendGate, loadSupportUpload } from "./supportSend.ts";
import { prepareContactTelegramMessage, type TelegramUrlKeyboard } from "./messageFormat.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "X-Support-Boundary-Version": "support-boundary-20261022-r1",
  "Access-Control-Expose-Headers": "X-Support-Boundary-Version",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface FileData {
  type: "photo" | "video" | "audio" | "voice" | "video_note" | "document";
  name: string;
  // Either base64 (small files) OR storage_path (large files via storage upload).
  base64?: string;
  storage_path?: string;
  storage_bucket?: string;
}

// PATCH-CONTACT-CENTER-VOICE-MESSAGES-V1
// Single resolver: fileType -> Telegram method + multipart field name.
// Used by BOTH transport paths (telegramSendFile, telegramSendFileFromBytes)
// so the matrix never drifts. Old types keep their previous behaviour bit-for-bit.
function resolveTelegramMediaTransport(type: FileData["type"]): { method: string; fieldName: string } {
  switch (type) {
    case "photo":      return { method: "sendPhoto",     fieldName: "photo" };
    case "video":      return { method: "sendVideo",     fieldName: "video" };
    case "audio":      return { method: "sendAudio",     fieldName: "audio" };
    case "voice":      return { method: "sendVoice",     fieldName: "voice" };
    case "video_note": return { method: "sendVideoNote", fieldName: "video_note" };
    default:           return { method: "sendDocument",  fieldName: "document" };
  }
}

interface ChatAction {
  support_bot_id?: string;
  support_request_id?: string;
  support_observed_incoming_id?: string | null;
  action: "send_message" | "get_messages" | "fetch_profile_photo" | "get_user_info" | "edit_message" | "delete_message" | "process_media_jobs" | "get_media_urls" | "bridge_ticket_message" | "sync_reaction" | "bridge_ticket_notification" | "sync_telegram_reaction";
  user_id?: string;
  message?: string;
  message_format?: "contact_markdown_v1";
  url_buttons?: unknown;
  file?: FileData;
  bot_id?: string;
  sender_type?: "bot" | "business";
  business_account_id?: string;
  limit?: number;
  message_id?: number;
  db_message_id?: string;
  message_ids?: string[]; // For get_media_urls action
  ticket_id?: string; // For bridge_ticket_message
  ticket_message_id?: string; // For bridge_ticket_message / sync_reaction
  emoji?: string; // For sync_reaction / sync_telegram_reaction
  remove?: boolean; // For sync_reaction / sync_telegram_reaction
  telegram_message_db_id?: string; // For sync_telegram_reaction (UUID from telegram_messages)
}

// Resolves a profile by either profiles.user_id (real auth user)
// or profiles.id (guest contact created from an unregistered Telegram user).
// Returns the profile with telegram_user_id when available.
async function resolveProfileForChat(
  supabase: any,
  userIdOrProfileId: string,
  extraColumns: string = "",
): Promise<any | null> {
  const cols = `telegram_user_id, telegram_link_bot_id${extraColumns ? ", " + extraColumns : ""}`;
  const { data: byUser } = await supabase
    .from("profiles")
    .select(cols)
    .eq("user_id", userIdOrProfileId)
    .not("telegram_user_id", "is", null)
    .limit(1)
    .maybeSingle();
  if (byUser?.telegram_user_id) return byUser;
  const { data: byId } = await supabase
    .from("profiles")
    .select(cols)
    .eq("id", userIdOrProfileId)
    .limit(1)
    .maybeSingle();
  return byId ?? null;
}

async function fetchAndSaveTelegramPhoto(
  supabase: any,
  botToken: string,
  telegramUserId: number,
  userId: string
): Promise<string | null> {
  try {
    // Get user profile photos from Telegram
    const photosResponse = await fetch(
      `https://api.telegram.org/bot${botToken}/getUserProfilePhotos?user_id=${telegramUserId}&limit=1`
    );
    const photosData = await photosResponse.json();

    if (!photosData.ok || !photosData.result?.photos?.[0]?.[0]) {
      console.log("No profile photo found for user", telegramUserId);
      return null;
    }

    // Get the smallest photo (good enough for avatar)
    const photo = photosData.result.photos[0][0];
    const fileId = photo.file_id;

    // Get file path
    const fileResponse = await fetch(
      `https://api.telegram.org/bot${botToken}/getFile?file_id=${fileId}`
    );
    const fileData = await fileResponse.json();

    if (!fileData.ok || !fileData.result?.file_path) {
      console.log("Failed to get file path");
      return null;
    }

    // Download the photo
    const photoUrl = `https://api.telegram.org/file/bot${botToken}/${fileData.result.file_path}`;
    const photoResponse = await fetch(photoUrl);
    const photoBlob = await photoResponse.arrayBuffer();

    // Upload to storage
    const fileName = `avatars/${userId}_telegram_${Date.now()}.jpg`;
    const { error: uploadError } = await supabase.storage
      .from("avatars")
      .upload(fileName, photoBlob, {
        contentType: "image/jpeg",
        upsert: true,
      });

    if (uploadError) {
      console.error("Failed to upload photo:", uploadError);
      return null;
    }

    // Get public URL
    const { data: urlData } = supabase.storage
      .from("avatars")
      .getPublicUrl(fileName);

    const avatarUrl = urlData?.publicUrl;

    if (avatarUrl) {
      // Update profile with avatar
      await supabase
        .from("profiles")
        .update({ avatar_url: avatarUrl })
        .eq("user_id", userId);
    }

    return avatarUrl;
  } catch (error) {
    console.error("Error fetching Telegram photo:", error);
    return null;
  }
}

async function telegramRequest(botToken: string, method: string, body: object) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
}

// Same current mutation eligibility as sync_telegram_reaction: canonical
// admin/superadmin OR communication:manage. A contact may also be staff;
// user_id is not an origin marker, so do not exclude the contact or other staff.
async function canManageTelegramReaction(supabase: any, actorId: string): Promise<boolean> {
  const roles = await Promise.all([
    supabase.rpc("has_role", { _user_id: actorId, _role: "admin" }),
    supabase.rpc("has_role", { _user_id: actorId, _role: "superadmin" }),
  ]);
  if (roles.some(result => result.error || typeof result.data !== "boolean")) {
    throw new Error("reaction_actor_permission_unknown");
  }
  if (roles.some(result => result.data)) return true;
  const access = await supabase.rpc("has_admin_section_access", {
    _user_id: actorId, _section_code: "communication", _min_level: "manage",
  });
  if (access.error || typeof access.data !== "boolean") {
    throw new Error("reaction_actor_permission_unknown");
  }
  return access.data;
}

async function latestOperatorReaction(supabase: any, messageId: string, allowed: Set<string>): Promise<string | null> {
  // A full page is not evidence of an empty eligible remainder. Fail closed
  // rather than clearing the bot when older candidates were not inspected.
  const limit = 1000;
  const { data: rows, error, count } = await supabase.from("telegram_message_reactions")
    .select("id,user_id,emoji,created_at", { count: "exact" }).eq("message_id", messageId)
    .order("created_at", { ascending: false }).order("id", { ascending: false })
    .range(0, limit - 1);
  if (error || !Array.isArray(rows)) throw new Error("reaction_remainder_unknown");
  const eligibility = new Map<string, boolean>();
  for (const row of rows) {
    if (!allowed.has(row.emoji)) continue;
    if (typeof row.user_id !== "string" || !row.user_id) throw new Error("reaction_actor_unknown");
    if (!eligibility.has(row.user_id)) {
      eligibility.set(row.user_id, await canManageTelegramReaction(supabase, row.user_id));
    }
    if (eligibility.get(row.user_id)) return row.emoji;
  }
  if (count !== rows.length) throw new Error("reaction_remainder_incomplete");
  return null;
}

function base64ToBytes(base64: string): Uint8Array {
  if (!base64) throw new Error("Empty base64 input");
  // Sanitize: strip data URL prefix, whitespace/newlines, normalize URL-safe alphabet, pad.
  let cleaned = String(base64).trim();
  if (cleaned.startsWith("data:") && cleaned.includes(",")) {
    cleaned = cleaned.slice(cleaned.indexOf(",") + 1);
  }
  cleaned = cleaned.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = cleaned.length % 4;
  if (pad === 2) cleaned += "==";
  else if (pad === 3) cleaned += "=";
  else if (pad === 1) throw new Error("Invalid base64 length");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new Error("Invalid base64 characters");
  }
  const binaryString = atob(cleaned);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

function guessMimeType(fileName: string, kind: FileData["type"]) {
  const lower = fileName.toLowerCase();
  if (kind === "photo") {
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".webp")) return "image/webp";
    return "image/jpeg";
  }
  if (kind === "voice") {
    // Voice MUST keep its real container so Telegram returns result.voice.
    // No silent OGG renaming — D4 probes confirmed Telegram accepts ogg/webm/m4a.
    if (lower.endsWith(".ogg") || lower.endsWith(".oga")) return "audio/ogg";
    if (lower.endsWith(".webm")) return "audio/webm";
    if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    return "audio/ogg";
  }
  if (kind === "audio") {
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    if (lower.endsWith(".m4a")) return "audio/mp4";
    if (lower.endsWith(".wav")) return "audio/wav";
    return "audio/mpeg";
  }
  if (kind === "video" || kind === "video_note") {
    if (lower.endsWith(".mp4")) return "video/mp4";
    if (lower.endsWith(".mov")) return "video/quicktime";
    if (lower.endsWith(".webm")) return "video/webm";
    return "video/mp4";
  }
  // document
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".docx"))
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (lower.endsWith(".doc")) return "application/msword";
  if (lower.endsWith(".xlsx"))
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
  if (lower.endsWith(".pptx"))
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (lower.endsWith(".ppt")) return "application/vnd.ms-powerpoint";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".rar")) return "application/vnd.rar";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

async function loadFileBytes(supabase: any, file: FileData): Promise<Uint8Array> {
  if (file.storage_path) {
    const bucket = file.storage_bucket || "telegram-media";
    const { data, error } = await supabase.storage.from(bucket).download(file.storage_path);
    if (error || !data) {
      throw new Error(`Failed to load file from storage: ${error?.message || "no data"}`);
    }
    const ab = await data.arrayBuffer();
    return new Uint8Array(ab);
  }
  if (!file.base64) throw new Error("File has neither base64 nor storage_path");
  return base64ToBytes(file.base64);
}

async function telegramSendFile(
  supabase: any,
  botToken: string,
  chatId: number,
  file: FileData,
  caption?: string,
  replyToMessageId?: number | null,
  businessConnectionId?: string | null,
  supportSend?: (form: FormData) => Promise<any>,
  preparedBytes?: Uint8Array,
  replyMarkup?: TelegramUrlKeyboard,
  parseMode?: "HTML",
) {
  // Load bytes from base64 (small files) or storage (large files)
  const bytes = preparedBytes ?? await loadFileBytes(supabase, file);

  let contentType = guessMimeType(file.name, file.type);
  let fileName = file.name;
  let finalBytes = bytes;

  // For video_note, ensure we have mp4 format
  // Telegram requires mp4 for video notes to display correctly
  if (file.type === "video_note") {
    // If it's webm, we need to ensure proper content type
    // The file will still be sent - Telegram sometimes accepts webm too
    // But we force the mp4 extension to help with client rendering
    if (file.name.toLowerCase().endsWith(".webm")) {
      // Keep the bytes but change the name to mp4
      // This is a workaround - Telegram may still reject but worth trying
      fileName = file.name.replace(/\.webm$/i, ".mp4");
      contentType = "video/mp4";
    }
  }

  const blob = new Blob([finalBytes], { type: contentType });

  const formData = new FormData();
  formData.append("chat_id", chatId.toString());
  if (businessConnectionId) formData.append("business_connection_id", businessConnectionId);
  if (caption) formData.append("caption", caption);
  if (replyMarkup) formData.append("reply_markup", JSON.stringify(replyMarkup));
  if (replyToMessageId) {
    formData.append("reply_parameters", JSON.stringify({
      message_id: replyToMessageId,
      allow_sending_without_reply: true,
    }));
  }

  // PATCH-CONTACT-CENTER-VOICE-MESSAGES-V1: shared resolver, single source of truth.
  const transport = resolveTelegramMediaTransport(file.type);
  const method = transport.method;
  const fieldName = transport.fieldName;

  if (file.type === "video_note") {
    // Video notes don't support captions
    formData.delete("caption");
    // Required: length parameter for circular video
    formData.append("length", "384");
  }
  if (file.type === "voice") {
    // Telegram sendVoice accepts an optional caption — keep it as-is.
    // Do NOT rename .webm/.m4a to .ogg: D4 probes confirmed Telegram returns
    // result.voice for all three real recorder formats. Renaming would break
    // duration metadata and produce a "0:00" voice bubble.
  }
  if (parseMode && formData.has("caption")) formData.append("parse_mode", parseMode);

  formData.append(fieldName, blob, fileName);

  if (supportSend) return await supportSend(formData);
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    body: formData,
  });

  return response.json();
}

/**
 * Send a file to Telegram from raw bytes (Uint8Array).
 * Uses Blob/File + FormData, no base64 layer.
 * fieldName depends on type: photo/video/audio/document.
 */
async function telegramSendFileFromBytes(
  botToken: string,
  chatId: number,
  bytes: Uint8Array,
  fileName: string,
  fileType: FileData["type"],
  mimeType: string,
  caption?: string
) {
  const blob = new Blob([bytes], { type: mimeType });
  const file = new File([blob], fileName, { type: mimeType });

  // PATCH-CONTACT-CENTER-VOICE-MESSAGES-V1: shared resolver.
  const transport = resolveTelegramMediaTransport(fileType);
  const method = transport.method;
  const fieldName = transport.fieldName;

  const formData = new FormData();
  formData.append("chat_id", String(chatId));
  formData.append(fieldName, file);

  if (fileType === "video_note") {
    // Video notes don't support captions; add length param
    formData.append("length", "384");
  } else {
    if (fileType === "video") {
      formData.append("supports_streaming", "true");
    }
    if (caption) {
      formData.append("caption", caption);
    }
  }

  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    body: formData,
  });
  return response.json();
}

Deno.serve(async (req) => {
if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Verify admin access
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Use anon client to validate user token with getClaims
    const anonClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } }
    });
    
    const token = authHeader.replace("Bearer ", "");
    const { data: claimsData, error: claimsError } = await anonClient.auth.getClaims(token);

    if (claimsError || !claimsData?.claims?.sub) {
      console.error("Auth error:", claimsError);
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    
    const user = { id: claimsData.claims.sub as string };

    // RBAC v3: allow admin/superadmin OR users with 'communication' section access (view+).
    // Mutations внутри функции защищены БД-политиками (manage) — здесь общий gate на 'view'.
    const [
      { data: hasAdmin },
      { data: hasSuperAdmin },
      { data: hasCommView },
    ] = await Promise.all([
      supabase.rpc("has_role", { _user_id: user.id, _role: "admin" }),
      supabase.rpc("has_role", { _user_id: user.id, _role: "superadmin" }),
      supabase.rpc("has_admin_section_access", {
        _user_id: user.id,
        _section_code: "communication",
        _min_level: "view",
      }),
    ]);

    if (!hasAdmin && !hasSuperAdmin && !hasCommView) {
      console.error(`[telegram-admin-chat][rbac] deny actor=${user.id} branch=section_view admin=${hasAdmin} superadmin=${hasSuperAdmin} communication_view=${hasCommView}`);
      return new Response(JSON.stringify({
        error: "communication:view required",
        error_code: "rbac_section_view_denied",
        actor: user.id,
      }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const payload: ChatAction = await req.json();
    const { action } = payload;

    // RBAC v3: explicit MANAGE gate for mutation actions.
    // Service role bypasses RLS, so DB policies are NOT a defense here — we must check in code.
    const READ_ACTIONS = new Set<string>([
      "get_messages",
      "fetch_profile_photo",
      "get_user_info",
      "get_media_urls",
    ]);
    const isMutation = !READ_ACTIONS.has(action);
    let hasCommManage: boolean | null = null;
    if (isMutation && !hasAdmin && !hasSuperAdmin) {
      const { data: hcm } = await supabase.rpc("has_admin_section_access", {
        _user_id: user.id,
        _section_code: "communication",
        _min_level: "manage",
      });
      hasCommManage = hcm ?? false;
      if (!hasCommManage) {
        console.error(`[telegram-admin-chat][rbac] deny actor=${user.id} branch=section_manage action=${action} admin=${hasAdmin} superadmin=${hasSuperAdmin} communication_manage=${hasCommManage}`);
        return new Response(JSON.stringify({
          error: "communication:manage required for this action",
          error_code: "rbac_section_manage_denied",
          action,
          actor: user.id,
        }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }
    console.log(`[telegram-admin-chat][rbac] allow actor=${user.id} action=${action} admin=${hasAdmin} superadmin=${hasSuperAdmin} communication_view=${hasCommView} communication_manage=${hasCommManage}`);



    try {
      await assertSupportAction(supabase, payload, user.id);
    } catch (error) {
      return new Response(JSON.stringify({ success: false, error: error instanceof Error ? error.message : "support_scope_denied" }), {
        status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    switch (action) {
      case "send_message": {
        const { user_id, file, bot_id, sender_type, business_account_id } = payload;
        let preparedMessage;
        try { preparedMessage = prepareContactTelegramMessage(payload); }
        catch (error) {
          return new Response(JSON.stringify({ success: false, error: error instanceof Error ? error.message : "invalid_message_format" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        const message = preparedMessage.text;
        const replyMarkup = preparedMessage.replyMarkup;
        const replyToMessageId = (payload as any).reply_to_message_id as number | null | undefined;

        if (!user_id || (!message && !file)) {
          return new Response(JSON.stringify({ error: "user_id and (message or file) required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        if (sender_type && sender_type !== "bot" && sender_type !== "business") {
          return new Response(JSON.stringify({ success: false, error: "invalid_sender_type" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get user's telegram_user_id from profile.
        // The dialog "user_id" we receive may be either profiles.user_id (real auth user)
        // or profiles.id (guest contact created from an unregistered Telegram user).
        // Query both shapes separately, prefer the auth-linked profile when present.
        let profile: { telegram_user_id: number | null; telegram_link_bot_id: string | null } | null = null;
        {
          const { data: byUser } = await supabase
            .from("profiles")
            .select("telegram_user_id, telegram_link_bot_id")
            .eq("user_id", user_id)
            .not("telegram_user_id", "is", null)
            .limit(1)
            .maybeSingle();
          if (byUser?.telegram_user_id) {
            profile = byUser;
          } else {
            const { data: byId } = await supabase
              .from("profiles")
              .select("telegram_user_id, telegram_link_bot_id")
              .eq("id", user_id)
              .limit(1)
              .maybeSingle();
            profile = byId ?? null;
          }
        }

        if (!profile?.telegram_user_id) {
          return new Response(JSON.stringify({ 
            error: "User has no linked Telegram account",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Resolve the requested sender on the server. The browser may select a
        // connection row id, but never supplies a raw Telegram connection id or
        // token. We additionally require this exact dialog to have been seen
        // through the selected Business account.
        const { data: lastBusinessMessage } = payload.support_bot_id ? { data: null } : await supabase
          .from("telegram_messages")
          .select("bot_id, business_connection_id, business_account_id")
          .eq("user_id", user_id)
          .eq("transport", "business")
          .not("business_connection_id", "is", null)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        let businessConnectionId: string | null = null;
        let businessAccountId: string | null = null;
        let businessBotId: string | null = null;
        if (sender_type === "business") {
          if (!business_account_id) {
            return new Response(JSON.stringify({ success: false, error: "business_account_required" }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          const { data: businessConnection } = await supabase
            .from("telegram_business_connections")
            .select("id, bot_id, connection_id, is_enabled, can_reply")
            .eq("id", business_account_id)
            .maybeSingle();
          if (!businessConnection?.is_enabled || !businessConnection?.can_reply) {
            return new Response(JSON.stringify({
              success: false,
              error: "business_reply_unavailable",
              message: "Telegram не разрешает отвечать от имени подключенного аккаунта",
            }), {
              status: 409,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          const { data: dialogConnection } = await supabase
            .from("telegram_messages")
            .select("id")
            .eq("user_id", user_id)
            .eq("transport", "business")
            .eq("business_account_id", businessConnection.id)
            .limit(1)
            .maybeSingle();
          if (!dialogConnection) {
            return new Response(JSON.stringify({ success: false, error: "business_sender_not_available_for_dialog" }), {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          businessConnectionId = businessConnection.connection_id;
          businessAccountId = businessConnection.id;
          businessBotId = businessConnection.bot_id;
        } else if (!sender_type && lastBusinessMessage?.business_connection_id) {
          // Backward compatibility for older clients during a rolling deploy.
          const { data: legacyConnection } = await supabase
            .from("telegram_business_connections")
            .select("id, bot_id, connection_id, is_enabled, can_reply")
            .eq("bot_id", lastBusinessMessage.bot_id)
            .eq("connection_id", lastBusinessMessage.business_connection_id)
            .maybeSingle();
          if (!legacyConnection?.is_enabled || !legacyConnection?.can_reply) {
            return new Response(JSON.stringify({
              success: false,
              error: "business_reply_unavailable",
              message: "Telegram не разрешает отвечать от имени подключенного аккаунта",
            }), {
              status: 409,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          businessConnectionId = legacyConnection.connection_id;
          businessAccountId = legacyConnection.id;
          businessBotId = legacyConnection.bot_id;
        }

        if (businessConnectionId && replyMarkup) {
          return new Response(JSON.stringify({ success: false, error: "Кнопки со ссылками доступны при отправке от бота" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }


        // Get bot token
        let botToken: string | null = null;
        let usedBotId: string | null = null;

        // Cancel delayed/generated sales replies before a human sends via the same bot.
        // Fail closed if a configured dialogue cannot be paused.
        if (businessAccountId && businessBotId) {
          const { data: salesCampaign, error: salesScopeError } = await supabase.from("sales_campaigns")
            .select("id").eq("business_account_id", businessAccountId).eq("bot_id", businessBotId)
            .eq("test_user_id", user_id).maybeSingle();
          if (salesScopeError) throw new Error("sales_pause_scope_failed");
          if (salesCampaign) {
            const { error: salesPauseError } = await supabase.rpc("sales_control", {
              p_campaign: salesCampaign.id, p_action: "pause", p_actor: user.id,
            });
            if (salesPauseError) throw new Error("sales_pause_failed");
          }
        }

        const requestedBotId = businessConnectionId ? businessBotId : bot_id;
        if (requestedBotId) {
          const { data: bot } = await supabase
            .from("telegram_bots")
            .select("id, bot_token_encrypted")
            .eq("id", requestedBotId)
            .eq("status", "active")
            .single();
          if (bot?.bot_token_encrypted) {
            botToken = bot.bot_token_encrypted;
            usedBotId = bot.id;
          } else {
            // STOP-guard: explicit bot_id provided but inactive/not found
            return new Response(JSON.stringify({ 
              error: "selected_bot_inactive", 
              message: "Selected bot is inactive or not found",
              success: false,
            }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
        }

        if (!botToken && profile.telegram_link_bot_id) {
          const { data: bot } = await supabase
            .from("telegram_bots")
            .select("id, bot_token_encrypted")
            .eq("id", profile.telegram_link_bot_id)
            .single();
          if (bot?.bot_token_encrypted) {
            botToken = bot.bot_token_encrypted;
            usedBotId = bot.id;
          }
        }

        // Fallback: use bot from the last incoming message in this dialog.
        // Covers guests without telegram_link_bot_id and cross-bot dialogs.
        if (!botToken) {
          const { data: lastIncoming } = await supabase
            .from("telegram_messages")
            .select("bot_id")
            .eq("user_id", user_id)
            .eq("direction", "incoming")
            .not("bot_id", "is", null)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (lastIncoming?.bot_id) {
            const { data: bot } = await supabase
              .from("telegram_bots")
              .select("id, bot_token_encrypted")
              .eq("id", lastIncoming.bot_id)
              .eq("status", "active")
              .maybeSingle();
            if (bot?.bot_token_encrypted) {
              botToken = bot.bot_token_encrypted;
              usedBotId = bot.id;
            }
          }
        }

        // Fallback to primary active bot
        if (!botToken) {
          const { data: primaryBots } = await supabase
            .from("telegram_bots")
            .select("id, bot_token_encrypted")
            .eq("is_primary", true)
            .eq("status", "active")
            .order("created_at", { ascending: true })
            .limit(1);
          const primaryBot = primaryBots?.[0];
          if (primaryBot?.bot_token_encrypted) {
            botToken = primaryBot.bot_token_encrypted;
            usedBotId = primaryBot.id;
          }
        }

        // Fallback to any active bot
        if (!botToken) {
          const { data: anyBots } = await supabase
            .from("telegram_bots")
            .select("id, bot_token_encrypted")
            .eq("status", "active")
            .order("created_at", { ascending: true })
            .limit(1);
          const anyBot = anyBots?.[0];
          if (anyBot?.bot_token_encrypted) {
            botToken = anyBot.bot_token_encrypted;
            usedBotId = anyBot.id;
          }
        }

        if (!botToken) {
          return new Response(JSON.stringify({ 
            error: "No bot available for sending messages",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const preparedSupportBytes = payload.support_bot_id ? await loadSupportUpload(supabase, anonClient, payload) : undefined;
        const supportGate = payload.support_bot_id ? createSupportSendGate(supabase, payload, user.id) : null;
        let sendResult: any;
        
        if (file) {
          // Send file. Payload/decoding problems are user-input errors, not edge runtime failures.
          try {
            sendResult = await telegramSendFile(
              supabase,
              botToken,
              profile.telegram_user_id,
              file,
              message || undefined,
              replyToMessageId ?? null,
              businessConnectionId,
              supportGate ? (form) => supportGate(async (recipient, signal) => {
                profile.telegram_user_id = Number(recipient);
                form.set('chat_id', recipient);
                const transport = resolveTelegramMediaTransport(file.type);
                const response = await fetch(`https://api.telegram.org/bot${botToken}/${transport.method}`, {method:'POST',body:form,signal});
                return await response.json();
              }) : undefined,
              preparedSupportBytes,
              replyMarkup,
              payload.message_format === "contact_markdown_v1" ? "HTML" : undefined,
            );
          } catch (fileErr) {
            const fileErrorMessage = fileErr instanceof Error ? fileErr.message : String(fileErr);
            console.warn("[telegram-admin-chat] file_send_prepare_failed", {
              error: fileErrorMessage,
              file_type: file?.type,
              file_name: file?.name,
              has_storage_path: !!file?.storage_path,
              has_base64: !!file?.base64,
            });
            await supabase.from("telegram_logs").insert({
              user_id,
              action: "ADMIN_CHAT_FILE",
              target: "user",
              status: "error",
              error_message: fileErrorMessage,
              meta: {
                failure_stage: "file_prepare",
                file_type: file?.type,
                file_name: file?.name,
                sent_by_admin: user.id,
              },
            });
            return new Response(JSON.stringify({
              success: false,
              error: payload.support_bot_id ? fileErrorMessage : "Не удалось обработать файл. Попробуйте выбрать файл заново.",
            }), {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
        } else {
          // Send text message
          const sendBody: Record<string, unknown> = {
            chat_id: profile.telegram_user_id,
            text: message,
            parse_mode: "HTML",
          };
          if (businessConnectionId) sendBody.business_connection_id = businessConnectionId;
          if (replyMarkup) sendBody.reply_markup = replyMarkup;
          if (replyToMessageId) {
            sendBody.reply_parameters = {
              message_id: replyToMessageId,
              allow_sending_without_reply: true,
            };
          }
          sendResult = supportGate ? await supportGate(async (recipient, signal) => {
            profile.telegram_user_id = Number(recipient);
            sendBody.chat_id = recipient;
            const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(sendBody),signal});
            return await response.json();
          }) : await telegramRequest(botToken, "sendMessage", sendBody);
        }

        // PATCH-CONTACT-CENTER-VOICE-MESSAGES-V1: voice STOP-guard.
        // Success criteria for voice: HTTP success + ok === true +
        // result.message_id + result.voice. If Telegram returned audio/document
        // or an empty result, do NOT silently accept it: delete the orphan
        // Telegram message and report a clear error to the admin.
        if (!payload.support_bot_id && file?.type === "voice" && sendResult?.ok && !sendResult?.result?.voice) {
          const orphanMid = sendResult?.result?.message_id;
          const classified =
            sendResult?.result?.audio ? "audio"
            : sendResult?.result?.document ? "document"
            : "unknown";
          console.warn("[telegram-admin-chat] voice_not_recognized", {
            user_id,
            file_name: file?.name,
            classified_as: classified,
            telegram_message_id: orphanMid,
          });
          if (orphanMid) {
            try {
              if (businessConnectionId) {
                await telegramRequest(botToken, "deleteBusinessMessages", {
                  business_connection_id: businessConnectionId,
                  message_ids: [orphanMid],
                });
              } else {
                await telegramRequest(botToken, "deleteMessage", {
                  chat_id: profile.telegram_user_id,
                  message_id: orphanMid,
                });
              }
            } catch (cleanupErr) {
              console.warn("[telegram-admin-chat] voice_cleanup_failed", cleanupErr);
            }
          }
          await supabase.from("telegram_logs").insert({
            user_id,
            action: "ADMIN_CHAT_FILE",
            target: "user",
            status: "error",
            error_message: `voice_classified_as_${classified}`,
            meta: {
              failure_stage: "voice_stop_guard",
              file_type: "voice",
              file_name: file?.name,
              classified_as: classified,
              telegram_response: sendResult,
              sent_by_admin: user.id,
            },
          });
          return new Response(JSON.stringify({
            success: false,
            error: `Telegram распознал файл как «${classified}», а не как голосовое. Отправка отменена.`,
          }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }


        // If file was sent successfully, download from Telegram and upload to Storage
        let storageBucket: string | null = null;
        let storagePath: string | null = null;
        let fileId: string | null = null;
        
        if (sendResult.ok && file) {
          try {
            // Get file_id from response based on file type
            const result = sendResult.result;
            
            if (result.video_note) {
              fileId = result.video_note.file_id;
            } else if (result.video) {
              fileId = result.video.file_id;
            } else if (result.photo && result.photo.length > 0) {
              fileId = result.photo[result.photo.length - 1].file_id;
            } else if (result.audio) {
              fileId = result.audio.file_id;
            } else if (result.voice) {
              fileId = result.voice.file_id;
            } else if (result.document) {
              fileId = result.document.file_id;
            }
            
            if (fileId) {
              // If file was already uploaded via storage_path, reuse it directly.
              if (file.storage_path) {
                storageBucket = file.storage_bucket || 'telegram-media';
                storagePath = file.storage_path;
                if (!payload.support_bot_id) console.log(`[OUTBOUND] Reusing storage path: bucket=${storageBucket} path=${storagePath}`);
              } else {
                // Small files came via base64: upload them now for UI preview.
                const localBytes = await loadFileBytes(supabase, file);

                // Sanitize filename for Supabase Storage (no cyrillic, spaces, special chars)
                const sanitizeOutboundFileName = (name: string): string => {
                  if (!name) return 'file';
                  const lastDot = name.lastIndexOf('.');
                  const ext = lastDot > 0 ? name.slice(lastDot).toLowerCase() : '';
                  const baseName = lastDot > 0 ? name.slice(0, lastDot) : name;
                  
                  const cyrToLat: Record<string, string> = {
                    'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'yo','ж':'zh','з':'z','и':'i',
                    'й':'y','к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r','с':'s','т':'t',
                    'у':'u','ф':'f','х':'kh','ц':'ts','ч':'ch','ш':'sh','щ':'sch','ъ':'','ы':'y','ь':'',
                    'э':'e','ю':'yu','я':'ya'
                  };
                  
                  let safe = baseName.toLowerCase();
                  for (const [cyr, lat] of Object.entries(cyrToLat)) {
                    safe = safe.replace(new RegExp(cyr, 'g'), lat);
                  }
                  
                  safe = safe
                    .replace(/\s+/g, '_')
                    .replace(/[^a-z0-9_.-]/g, '')
                    .replace(/_+/g, '_')
                    .slice(0, 100);
                  
                  return (safe || 'file') + ext;
                };
                
                const safeOutboundName = sanitizeOutboundFileName(file.name);
                
                storageBucket = 'telegram-media';
                storagePath = `outbound/${user_id}/${Date.now()}_${safeOutboundName}`;
                const { data: uploadData, error: uploadError } = await supabase.storage
                  .from(storageBucket)
                  .upload(storagePath, localBytes, { 
                    contentType: guessMimeType(file.name, file.type),
                    upsert: false 
                  });
                
                if (uploadData && !uploadError) {
                  console.log(`[OUTBOUND] Upload OK: bucket=${storageBucket} path=${storagePath} bytes=${localBytes.byteLength}`);
                } else {
                  console.error(`[OUTBOUND] Upload FAILED: path=${storagePath}`, uploadError);
                  await supabase.from('audit_logs').insert({
                    actor_type: 'system',
                    actor_label: 'telegram-admin-chat',
                    action: 'telegram_media_upload_failed',
                    meta: { error: uploadError?.message, bucket: storageBucket, path: storagePath, file_name: file?.name }
                  });
                  storageBucket = null;
                  storagePath = null;
                }
              }
            }
          } catch (uploadErr) {
            console.error("Failed to upload file to storage:", uploadErr);
            storageBucket = null;
            storagePath = null;
          }
        }

        // Log the message
        const messageLogData = {
          user_id,
          telegram_user_id: profile.telegram_user_id,
          bot_id: usedBotId,
          direction: "outgoing",
          message_text: message || null,
          message_id: sendResult.ok ? sendResult.result.message_id : null,
          reply_to_message_id: replyToMessageId ?? null,
          sent_by_admin: user.id,
          status: sendResult.ok ? "sent" : "failed",
          error_message: sendResult.ok ? null : sendResult.description,
          meta: { 
            telegram_response: sendResult,
            file_type: file?.type || null,
            file_name: file?.name || null,
            file_id: fileId,
            storage_bucket: storageBucket,
            storage_path: storagePath,
            mime_type: file ? guessMimeType(file.name, file.type) : null,
            source: businessConnectionId ? "telegram_business" : "contact_center",
            message_origin: "crm_operator",
            reply_markup: replyMarkup ?? null,
            message_format: payload.message_format ?? null,
          },
          transport: businessConnectionId ? "business" : "bot",
          business_connection_id: businessConnectionId,
          business_account_id: businessAccountId,
          message_origin: "crm_operator",
        };

        await supabase.from("telegram_messages").insert(messageLogData);

        if (businessAccountId) {
          await supabase
            .from("telegram_business_connections")
            .update({
              last_event_at: new Date().toISOString(),
              last_error: sendResult.ok ? null : (sendResult.description || "telegram_send_failed"),
              updated_at: new Date().toISOString(),
            })
            .eq("id", businessAccountId);
        }

        // Also log to telegram_logs for consistency
        await supabase.from("telegram_logs").insert({
          user_id,
          action: file ? "ADMIN_CHAT_FILE" : "ADMIN_CHAT_MESSAGE",
          target: "user",
          status: sendResult.ok ? "ok" : "error",
          error_message: sendResult.ok ? null : sendResult.description,
          meta: {
            message_preview: message?.substring(0, 100),
            file_type: file?.type,
            file_name: file?.name,
            sent_by_admin: user.id,
            transport: businessConnectionId ? "business" : "bot",
            business_connection_id: businessConnectionId,
          },
        });

        return new Response(JSON.stringify({
          success: sendResult.ok,
          warning: sendResult.support_warning || null,
          message_id: sendResult.result?.message_id,
          error: sendResult.ok ? null : sendResult.description,
        }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      case "get_messages": {
        const { user_id, limit = 50 } = payload;
        
        // STOP-guard: normalize limit to safe range [1, 200]
        const safeLimit = Math.max(1, Math.min(limit ?? 50, 200));

        if (!user_id) {
          return new Response(JSON.stringify({ error: "user_id required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const { data: messages, error: messagesError } = await supabase
          .from("telegram_messages")
          .select(`
            *,
            telegram_bots(id, bot_name, bot_username),
            admin_profile:profiles!telegram_messages_sent_by_admin_fkey(full_name, avatar_url)
          `)
          .eq("user_id", user_id)
          .order("created_at", { ascending: false })  // DESC - get LATEST N messages
          .limit(safeLimit);
        
        // Helper to build raw/ui debug info
        const buildOrderDebug = (rawMessages: any[], uiMessages: any[]) => {
          const rawFirst = rawMessages[0]?.created_at || null;
          const rawLast = rawMessages[rawMessages.length - 1]?.created_at || null;
          const uiFirst = uiMessages[0]?.created_at || null;
          const uiLast = uiMessages[uiMessages.length - 1]?.created_at || null;
          
          return {
            safe_limit: safeLimit,
            raw_count: rawMessages.length,
            raw_first_created_at: rawFirst,
            raw_last_created_at: rawLast,
            raw_order_ok_desc: rawFirst && rawLast ? new Date(rawFirst).getTime() >= new Date(rawLast).getTime() : true,
            ui_count: uiMessages.length,
            ui_first_created_at: uiFirst,
            ui_last_created_at: uiLast,
            ui_order_ok_asc: uiFirst && uiLast ? new Date(uiFirst).getTime() <= new Date(uiLast).getTime() : true,
          };
        };

        const isPdfLike = (meta: any) => {
          const name = String(meta?.file_name || "").toLowerCase();
          const mime = String(meta?.mime_type || "").toLowerCase();
          return name.endsWith(".pdf") || mime === "application/pdf";
        };

        // Helper to detect non-PDF documents (DOCX, XLSX, CSV, etc.)
        // === OPTIMIZED BATCH SIGNED URL GENERATION ===
        // P2: Parallel processing with concurrency limit, single batch audit log
        const CONCURRENCY_LIMIT = 10;
        const BUDGET_MS = 2000; // 2 second timeout budget

        const enrichMessagesWithSignedUrls = async (messages: any[]) => {
          const startMs = Date.now();
          let urlCount = 0;
          let errorCount = 0;

          // Filter messages that need URL generation
          const needsUrl = messages.filter(m => {
            const meta = m.meta || {};
            return meta.storage_bucket && meta.storage_path && !meta.file_url;
          });

          // Process in batches with concurrency limit
          for (let i = 0; i < needsUrl.length; i += CONCURRENCY_LIMIT) {
            // Check timeout budget
            if (Date.now() - startMs > BUDGET_MS) {
              console.log(`[ENRICH] Timeout budget exceeded after ${i} messages`);
              break;
            }

            const batch = needsUrl.slice(i, i + CONCURRENCY_LIMIT);
            await Promise.all(
              batch.map(async (msg) => {
                const meta = msg.meta || {};
                try {
                  const signedOptions = isPdfLike(meta) 
                    ? { download: false }
                    : isDocLike(meta) 
                      ? { download: meta.file_name || "file" }
                      : undefined;

                  const { data: signedData, error: signedError } = await supabase.storage
                    .from(meta.storage_bucket)
                    .createSignedUrl(meta.storage_path, 3600, signedOptions as any);

                  if (signedData && !signedError) {
                    meta.file_url = signedData.signedUrl;
                    urlCount++;
                  } else if (signedError) {
                    errorCount++;
                  }
                } catch (e) {
                  console.error("Error creating signed URL:", e);
                  errorCount++;
                }
              })
            );
          }

          // PATCH-CONTACT-CENTER-TELEGRAM-CHAT-PERFORMANCE-V1:
          // синхронный INSERT в audit_logs удалён из critical path.
          // Оставляем только компактный console-лог; endpoint более не
          // используется UI (см. RPC admin_get_telegram_messages_fast_v1),
          // но код сохранён на случай внешних вызовов.
          if (urlCount > 0 || errorCount > 0) {
            const elapsedMs = Date.now() - startMs;
            console.log(`[ENRICH] Batch complete: ${urlCount} URLs generated, ${errorCount} errors, ${elapsedMs}ms`);
          }

          return messages;
        };

        if (messagesError) {
          // Fallback without admin profile join if FK doesn't exist
          const { data: fallbackMessages, error: fallbackError } = await supabase
            .from("telegram_messages")
            .select(`
              *,
              telegram_bots(id, bot_name, bot_username)
            `)
            .eq("user_id", user_id)
            .order("created_at", { ascending: false })  // DESC - get LATEST N messages
            .limit(safeLimit);
          
          if (fallbackError) {
            return new Response(JSON.stringify({ error: fallbackError.message }), {
              status: 500,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          
          // Manually fetch admin profiles
          const adminIds = [...new Set((fallbackMessages || [])
            .filter((m: any) => m.sent_by_admin)
            .map((m: any) => m.sent_by_admin))];
          
          let adminProfiles: Record<string, { full_name: string | null; avatar_url: string | null }> = {};
          if (adminIds.length > 0) {
            const { data: profiles } = await supabase
              .from("profiles")
              .select("user_id, full_name, avatar_url")
              .in("user_id", adminIds);
            
            if (profiles) {
              profiles.forEach((p: any) => {
                adminProfiles[p.user_id] = { full_name: p.full_name, avatar_url: p.avatar_url };
              });
            }
          }
          
          const rawFallback = fallbackMessages || [];
          // Reverse to ASC for UI (oldest at top, newest at bottom), then enrich
          const messagesAsc = [...rawFallback].reverse().map((m: any) => ({
            ...m,
            admin_profile: m.sent_by_admin ? adminProfiles[m.sent_by_admin] || { full_name: null, avatar_url: null } : null,
          }));
          
          // Use optimized batch enrichment
          const enrichedMessages = await enrichMessagesWithSignedUrls(messagesAsc);
          
          // Debug for fallback branch
          const orderDebug = buildOrderDebug(rawFallback, enrichedMessages);
          const last5 = enrichedMessages.slice(-5).map((m: any) => {
            const meta = m?.meta || {};
            return {
              msg_id: m?.id ?? null,
              file_type: meta.file_type ?? null,
              has_bucket: !!meta.storage_bucket,
              has_path: !!meta.storage_path,
              url_set: !!meta.file_url,
            };
          });
          
          return new Response(JSON.stringify({ messages: enrichedMessages, debug: { ...orderDebug, last5 } }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const rawMessages = messages || [];
        // Reverse to ASC for UI (oldest at top, newest at bottom), then enrich using optimized batch
        const messagesAsc = [...rawMessages].reverse();
        const enrichedMessages = await enrichMessagesWithSignedUrls(messagesAsc);

        // Debug: raw vs UI ordering proof + last5 url enrichment
        const orderDebug = buildOrderDebug(rawMessages, enrichedMessages);
        const last5 = enrichedMessages.slice(-5).map((m: any) => {
          const meta = m?.meta || {};
          return {
            msg_id: m?.id ?? null,
            file_type: meta.file_type ?? null,
            has_bucket: !!meta.storage_bucket,
            has_path: !!meta.storage_path,
            url_set: !!meta.file_url,
          };
        });

        return new Response(JSON.stringify({ messages: enrichedMessages, debug: { ...orderDebug, last5 } }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      case "fetch_profile_photo": {
        const { user_id } = payload;

        if (!user_id) {
          return new Response(JSON.stringify({ error: "user_id required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get user's telegram info (supports both auth user_id and guest profile id)
        const profile = await resolveProfileForChat(supabase, user_id, "avatar_url");

        if (!profile?.telegram_user_id) {
          return new Response(JSON.stringify({ 
            error: "User has no linked Telegram account",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get bot token
        let botToken: string | null = null;

        if (profile.telegram_link_bot_id) {
          const { data: bot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("id", profile.telegram_link_bot_id)
            .single();
          if (bot?.bot_token_encrypted) {
            botToken = bot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          if (anyBot?.bot_token_encrypted) {
            botToken = anyBot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          return new Response(JSON.stringify({ 
            error: "No bot available",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const avatarUrl = await fetchAndSaveTelegramPhoto(
          supabase,
          botToken,
          profile.telegram_user_id,
          user_id
        );

        return new Response(JSON.stringify({
          success: !!avatarUrl,
          avatar_url: avatarUrl,
        }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      case "get_user_info": {
        const { user_id } = payload;

        if (!user_id) {
          return new Response(JSON.stringify({ error: "user_id required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get user's telegram info (supports both auth user_id and guest profile id)
        const profile = await resolveProfileForChat(supabase, user_id);

        if (!profile?.telegram_user_id) {
          return new Response(JSON.stringify({ 
            error: "User has no linked Telegram account",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get bot token
        let botToken: string | null = null;

        if (profile.telegram_link_bot_id) {
          const { data: bot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("id", profile.telegram_link_bot_id)
            .single();
          if (bot?.bot_token_encrypted) {
            botToken = bot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          if (anyBot?.bot_token_encrypted) {
            botToken = anyBot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          return new Response(JSON.stringify({ 
            error: "No bot available",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get chat info from Telegram (includes bio for private chats)
        const chatInfoResponse = await fetch(
          `https://api.telegram.org/bot${botToken}/getChat?chat_id=${profile.telegram_user_id}`
        );
        const chatInfo = await chatInfoResponse.json();

        if (!chatInfo.ok) {
          return new Response(JSON.stringify({ 
            error: chatInfo.description || "Failed to get user info",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const result = chatInfo.result;
        
        return new Response(JSON.stringify({
          success: true,
          user_info: {
            id: result.id,
            first_name: result.first_name,
            last_name: result.last_name,
            username: result.username,
            bio: result.bio, // Available in getChat for private chats
            has_private_forwards: result.has_private_forwards,
            // Note: Telegram Bot API doesn't provide registration date or name change history
            // That information is only available through Telegram's MTProto API
          },
        }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      case "edit_message": {
        const { user_id, message, message_id, db_message_id } = payload;

        if (!user_id || !message || !message_id) {
          return new Response(JSON.stringify({ error: "user_id, message, and message_id required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get user's telegram_user_id from profile (supports auth user_id and guest profile id)
        const profile = await resolveProfileForChat(supabase, user_id);

        if (!profile?.telegram_user_id) {
          return new Response(JSON.stringify({ 
            error: "User has no linked Telegram account",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const { data: sourceMessage } = db_message_id
          ? await supabase
              .from("telegram_messages")
              .select("bot_id, transport, business_connection_id, meta")
              .eq("id", db_message_id)
              .maybeSingle()
          : { data: null };

        // Get bot token
        let botToken: string | null = null;

        const editBotId = sourceMessage?.bot_id || profile.telegram_link_bot_id;
        if (editBotId) {
          const { data: bot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("id", editBotId)
            .single();
          if (bot?.bot_token_encrypted) {
            botToken = bot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          if (anyBot?.bot_token_encrypted) {
            botToken = anyBot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          return new Response(JSON.stringify({ 
            error: "No bot available",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const editBody: Record<string, unknown> = {
          chat_id: profile.telegram_user_id,
          message_id: message_id,
          text: message,
          parse_mode: "HTML",
        };
        if (sourceMessage?.transport === "business" && sourceMessage.business_connection_id) {
          editBody.business_connection_id = sourceMessage.business_connection_id;
        }
        const editResult = await telegramRequest(botToken, "editMessageText", editBody);

        if (editResult.ok && db_message_id) {
          // Update message in database
          await supabase
            .from("telegram_messages")
            .update({ 
              message_text: message,
              meta: { ...(sourceMessage?.meta || {}), edited: true, edited_at: new Date().toISOString() }
            })
            .eq("id", db_message_id);
        }

        // Log the edit action
        await supabase.from("telegram_logs").insert({
          user_id,
          action: "ADMIN_EDIT_MESSAGE",
          target: "message",
          status: editResult.ok ? "ok" : "error",
          error_message: editResult.ok ? null : editResult.description,
          meta: {
            message_id,
            edited_by: user.id,
          },
        });

        return new Response(JSON.stringify({
          success: editResult.ok,
          error: editResult.ok ? null : editResult.description,
        }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      case "delete_message": {
        const { user_id, message_id, db_message_id } = payload;

        if (!user_id || !message_id) {
          return new Response(JSON.stringify({ error: "user_id and message_id required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get user's telegram_user_id from profile (supports auth user_id and guest profile id)
        const profile = await resolveProfileForChat(supabase, user_id);

        if (!profile?.telegram_user_id) {
          return new Response(JSON.stringify({ 
            error: "User has no linked Telegram account",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const { data: sourceMessage } = db_message_id
          ? await supabase
              .from("telegram_messages")
              .select("bot_id, transport, business_connection_id")
              .eq("id", db_message_id)
              .maybeSingle()
          : { data: null };

        // Get bot token
        let botToken: string | null = null;

        const deleteBotId = sourceMessage?.bot_id || profile.telegram_link_bot_id;
        if (deleteBotId) {
          const { data: bot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("id", deleteBotId)
            .single();
          if (bot?.bot_token_encrypted) {
            botToken = bot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          if (anyBot?.bot_token_encrypted) {
            botToken = anyBot.bot_token_encrypted;
          }
        }

        if (!botToken) {
          return new Response(JSON.stringify({ 
            error: "No bot available",
            success: false,
          }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const deleteResult = sourceMessage?.transport === "business" && sourceMessage.business_connection_id
          ? await telegramRequest(botToken, "deleteBusinessMessages", {
              business_connection_id: sourceMessage.business_connection_id,
              message_ids: [message_id],
            })
          : await telegramRequest(botToken, "deleteMessage", {
              chat_id: profile.telegram_user_id,
              message_id: message_id,
            });

        if (deleteResult.ok && db_message_id) {
          // 1) Fetch message to find attached storage object (if any)
          const { data: msgRow } = await supabase
            .from("telegram_messages")
            .select("meta, file_url, file_name, file_type")
            .eq("id", db_message_id)
            .maybeSingle();

          const meta: any = (msgRow?.meta as any) || {};
          const bucket: string | null =
            meta.storage_bucket || meta.storageBucket || null;
          const path: string | null =
            meta.storage_path || meta.storagePath || null;

          // 2) Remove the storage object so it no longer takes space
          if (bucket && path) {
            try {
              const { error: rmErr } = await supabase.storage
                .from(bucket)
                .remove([path]);
              if (rmErr) {
                console.warn("[delete_message] storage remove failed", rmErr);
              }
            } catch (e) {
              console.warn("[delete_message] storage remove threw", e);
            }
          }

          // 3) Hard-delete reactions tied to the message (defensive)
          try {
            await supabase
              .from("telegram_reactions")
              .delete()
              .eq("message_db_id", db_message_id);
          } catch (e) {
            // table may not exist in some envs — ignore
          }

          // 4) Hard-delete the message row itself
          await supabase
            .from("telegram_messages")
            .delete()
            .eq("id", db_message_id);
        }

        // Log the delete action
        await supabase.from("telegram_logs").insert({
          user_id,
          action: "ADMIN_DELETE_MESSAGE",
          target: "message",
          status: deleteResult.ok ? "ok" : "error",
          error_message: deleteResult.ok ? null : deleteResult.description,
          meta: {
            message_id,
            deleted_by: user.id,
          },
        });

        return new Response(JSON.stringify({
          success: deleteResult.ok,
          error: deleteResult.ok ? null : deleteResult.description,
        }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      case "process_media_jobs": {
        const limit = Math.min(Math.max(Number(payload.limit || 5), 1), 20);
        const filterUserId = payload.user_id || null;
        const messageDbId = payload.db_message_id || null;

        const workerUrl = `${supabaseUrl}/functions/v1/telegram-media-worker`;
        const workerToken = Deno.env.get("TELEGRAM_MEDIA_WORKER_TOKEN");

        if (!workerToken) {
          return new Response(JSON.stringify({ error: "Worker token not configured" }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        try {
          // Historical records may say `upload_status=pending` even when the
          // original webhook failed before creating media_jobs. An explicit
          // retry from the contact center repairs that missing queue item from
          // the canonical Telegram message metadata.
          if (messageDbId) {
            const { data: sourceMessage, error: sourceError } = await supabase
              .from("telegram_messages")
              .select("id, user_id, bot_id, meta")
              .eq("id", messageDbId)
              .maybeSingle();

            if (sourceError || !sourceMessage) {
              return new Response(JSON.stringify({ error: "Message not found" }), {
                status: 404,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              });
            }
            if (filterUserId && sourceMessage.user_id !== filterUserId) {
              return new Response(JSON.stringify({ error: "Message does not belong to dialog" }), {
                status: 400,
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              });
            }

            const meta = (sourceMessage.meta || {}) as Record<string, unknown>;
            const telegramFileId = String(meta.file_id || meta.telegram_file_id || "").trim();
            if (!telegramFileId || !sourceMessage.bot_id) {
              await supabase
                .from("telegram_messages")
                .update({
                  meta: {
                    ...meta,
                    upload_status: "unavailable",
                    upload_error: "legacy_file_reference_missing",
                  },
                })
                .eq("id", messageDbId);
              return new Response(JSON.stringify({
                ok: true,
                processed: 0,
                unavailable: true,
              }), {
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              });
            }

            const { data: existingJob } = await supabase
              .from("media_jobs")
              .select("id, status")
              .eq("message_db_id", messageDbId)
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();

            if (!existingJob) {
              const { error: insertJobError } = await supabase.from("media_jobs").insert({
                message_db_id: messageDbId,
                user_id: sourceMessage.user_id,
                bot_id: sourceMessage.bot_id,
                telegram_file_id: telegramFileId,
                file_type: meta.file_type || null,
                file_name: meta.file_name || null,
              });
              if (insertJobError) throw insertJobError;
            } else if (existingJob.status !== "processing") {
              const { error: resetJobError } = await supabase
                .from("media_jobs")
                .update({
                  status: "pending",
                  attempts: 0,
                  last_error: null,
                  locked_at: null,
                })
                .eq("id", existingJob.id);
              if (resetJobError) throw resetJobError;
            }
          }

          const res = await fetch(workerUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Worker-Token": workerToken,
            },
            body: JSON.stringify({
              limit,
              user_id: filterUserId,
              message_db_id: messageDbId,
            }),
          });

          const json = await res.json().catch(() => ({ ok: false, error: "bad_json" }));
          return new Response(JSON.stringify(json), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
            status: res.status,
          });
        } catch (fetchErr) {
          console.error("[ADMIN-CHAT] process_media_jobs fetch failed:", fetchErr);
          return new Response(JSON.stringify({ error: "Worker call failed" }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }

      // P3: Lazy loading - get signed URLs for specific message IDs on demand
      case "get_media_urls": {
        const { message_ids } = payload;
        
        if (!Array.isArray(message_ids) || message_ids.length === 0) {
          return new Response(JSON.stringify({ error: "message_ids array required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // STOP-guard: max 20 URLs per request
        const safeIds = message_ids.slice(0, 20);
        const startMs = Date.now();
        const BUDGET_MS = 3000; // 3 second timeout
        const CONCURRENCY = 5;

        const { data: messages } = await supabase
          .from("telegram_messages")
          .select("id, meta")
          .in("id", safeIds);

        const results: Record<string, string | null> = {};
        let urlCount = 0;
        let errorCount = 0;

        const isPdfLike = (meta: any) => {
          const name = String(meta?.file_name || "").toLowerCase();
          const mime = String(meta?.mime_type || "").toLowerCase();
          return name.endsWith(".pdf") || mime === "application/pdf";
        };

        const isDocLike = (meta: any) => {
          const ft = String(meta?.file_type || "").toLowerCase();
          const mime = String(meta?.mime_type || "").toLowerCase();
          return ft === "document" || 
                 (mime.includes("application/") && !mime.includes("application/pdf")) || 
                 mime.includes("text/");
        };

        // Process with concurrency limit
        for (let i = 0; i < (messages || []).length; i += CONCURRENCY) {
          if (Date.now() - startMs > BUDGET_MS) break;

          const batch = (messages || []).slice(i, i + CONCURRENCY);
          const batchResults = await Promise.all(
            batch.map(async (msg: any) => {
              const meta = msg.meta || {};
              if (!meta.storage_bucket || !meta.storage_path) {
                return { id: msg.id, url: null };
              }
              try {
                // Return inline URLs for previews. The client derives a
                // separate `download=filename` URL only for the Download action.
                const signedOptions = isPdfLike(meta)
                  ? { download: false }
                  : undefined;

                const { data } = await supabase.storage
                  .from(meta.storage_bucket)
                  .createSignedUrl(meta.storage_path, 3600, signedOptions as any);
                
                if (data?.signedUrl) {
                  urlCount++;
                  return { id: msg.id, url: data.signedUrl };
                }
                return { id: msg.id, url: null };
              } catch (e) {
                errorCount++;
                return { id: msg.id, url: null };
              }
            })
          );
          batchResults.forEach(r => { results[r.id] = r.url; });
        }

        // Single batch audit log
        if (urlCount > 0 || errorCount > 0) {
          try {
            await supabase.from('audit_logs').insert({
              actor_type: 'system',
              actor_label: 'telegram-admin-chat',
              action: 'lazy_media_urls_batch',
              meta: { count: urlCount, errors: errorCount, ms: Date.now() - startMs, requested: safeIds.length }
            });
          } catch { /* ignore */ }
        }

        return new Response(JSON.stringify({ urls: results }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // ==========================================
      // BRIDGE TICKET MESSAGE TO TELEGRAM
      // ==========================================
      case "bridge_ticket_message": {
        const { ticket_id, ticket_message_id } = payload;

        if (!ticket_id || !ticket_message_id) {
          return new Response(JSON.stringify({ error: "ticket_id and ticket_message_id required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get ticket with bridge settings
        const { data: ticket, error: ticketError } = await supabase
          .from("support_tickets")
          .select("id, telegram_bridge_enabled, telegram_user_id, profile_id")
          .eq("id", ticket_id)
          .single();

        if (ticketError || !ticket) {
          return new Response(JSON.stringify({ error: "Ticket not found" }), {
            status: 404,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Resolve telegram_user_id: from ticket or from profile
        let tgUserId = ticket.telegram_user_id;
        if (!tgUserId && ticket.profile_id) {
          const { data: prof } = await supabase
            .from("profiles")
            .select("telegram_user_id")
            .eq("id", ticket.profile_id)
            .single();
          tgUserId = prof?.telegram_user_id ?? null;

          // Auto-set on ticket for future calls
          if (tgUserId) {
            await supabase
              .from("support_tickets")
              .update({ telegram_user_id: tgUserId, telegram_bridge_enabled: true })
              .eq("id", ticket_id);
          }
        }

        if (!tgUserId) {
          return new Response(JSON.stringify({ error: "User has no linked Telegram", success: false }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get the ticket message (include attachments)
        const { data: ticketMsg, error: msgError } = await supabase
          .from("ticket_messages")
          .select("id, message, is_internal, author_type, attachments")
          .eq("id", ticket_message_id)
          .single();

        if (msgError || !ticketMsg) {
          return new Response(JSON.stringify({ error: "Message not found" }), {
            status: 404,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // CRITICAL: NEVER send internal notes to Telegram
        if (ticketMsg.is_internal) {
          return new Response(JSON.stringify({ error: "Cannot bridge internal notes", success: false }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Idempotency: check if already synced
        const { data: existingSync } = await supabase
          .from("ticket_telegram_sync")
          .select("id")
          .eq("ticket_message_id", ticket_message_id)
          .eq("direction", "to_telegram")
          .maybeSingle();

        if (existingSync) {
          return new Response(JSON.stringify({ success: true, already_sent: true }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get bot token
        let botToken: string | null = null;
        let usedBotId: string | null = null;

        // Try profile's linked bot first
        if (ticket.profile_id) {
          const { data: prof } = await supabase
            .from("profiles")
            .select("telegram_link_bot_id")
            .eq("id", ticket.profile_id)
            .single();

          if (prof?.telegram_link_bot_id) {
            const { data: bot } = await supabase
              .from("telegram_bots")
              .select("id, bot_token_encrypted")
              .eq("id", prof.telegram_link_bot_id)
              .single();
            if (bot?.bot_token_encrypted) {
              botToken = bot.bot_token_encrypted;
              usedBotId = bot.id;
            }
          }
        }

        // Fallback to any active bot
        if (!botToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("id, bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          if (anyBot?.bot_token_encrypted) {
            botToken = anyBot.bot_token_encrypted;
            usedBotId = anyBot.id;
          }
        }

        if (!botToken) {
          return new Response(JSON.stringify({ error: "No bot available", success: false }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Format the message for Telegram
        const prefix = ticketMsg.author_type === "support" ? "💬 <b>Поддержка:</b>\n" : "";
        const tgText = ticketMsg.message ? `${prefix}${ticketMsg.message}` : "";

        // Check if message has object-format attachments (robust: find first object attachment)
        const attachments = ticketMsg.attachments;
        const firstObjAtt = Array.isArray(attachments)
          ? attachments.find((a: any) => typeof a === "object" && a?.bucket && a?.path)
          : null;
        const hasObjectAttachments = !!firstObjAtt;

        let sendResult: any;

        if (hasObjectAttachments) {
          // Send media file from Storage
          const att = firstObjAtt as { bucket: string; path: string; file_name: string; mime: string; kind?: string };
          try {
            const { data: fileData, error: downloadError } = await supabase.storage
              .from(att.bucket)
              .download(att.path);

            if (downloadError || !fileData) {
              console.error("[bridge] Failed to download attachment:", downloadError);
              // Fallback to text-only
              sendResult = await telegramRequest(botToken, "sendMessage", {
                chat_id: tgUserId,
                text: tgText || "(вложение недоступно)",
                parse_mode: "HTML",
              });
            } else {
              const arrayBuffer = await fileData.arrayBuffer();
              const bytes = new Uint8Array(arrayBuffer);

              // Determine file type: priority kind -> fallback by mime
              let fileType: "photo" | "video" | "audio" | "video_note" | "document" = "document";
              if (att.kind === "video_note") {
                fileType = "video_note";
              } else if (att.kind === "photo" || att.mime?.startsWith("image/")) {
                fileType = "photo";
              } else if (att.kind === "video" || att.mime?.startsWith("video/")) {
                fileType = "video";
              } else if (att.kind === "audio" || att.mime?.startsWith("audio/")) {
                fileType = "audio";
              }

              sendResult = await telegramSendFileFromBytes(
                botToken,
                tgUserId,
                bytes,
                att.file_name,
                fileType,
                att.mime || "application/octet-stream",
                tgText || undefined
              );

              // STOP-guard: if Telegram rejected the file, fallback to text-only
              if (!sendResult.ok) {
                console.error("[bridge] Telegram rejected file:", sendResult.description);
                if (tgText) {
                  sendResult = await telegramRequest(botToken, "sendMessage", {
                    chat_id: tgUserId,
                    text: tgText,
                    parse_mode: "HTML",
                  });
                  // Mark as partial success — text sent, media failed
                  sendResult._media_fallback = true;
                  sendResult._media_error = "tg_send_failed";
                }
              }
            }
          } catch (mediaErr) {
            console.error("[bridge] Media send error:", mediaErr);
            // Fallback to text
            sendResult = await telegramRequest(botToken, "sendMessage", {
              chat_id: tgUserId,
              text: tgText || "(ошибка отправки вложения)",
              parse_mode: "HTML",
            });
          }
        } else {
          // Text-only message
          sendResult = await telegramRequest(botToken, "sendMessage", {
            chat_id: tgUserId,
            text: tgText,
            parse_mode: "HTML",
          });
        }

        if (!sendResult.ok) {
          return new Response(JSON.stringify({ error: sendResult.description, success: false }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Record sync
        await supabase.from("ticket_telegram_sync").insert({
          ticket_id,
          ticket_message_id,
          telegram_message_id: sendResult.result?.message_id,
          direction: "to_telegram",
        });

        // Audit log
        await supabase.from("audit_logs").insert({
          actor_type: "system",
          actor_user_id: null,
          actor_label: "telegram-admin-chat",
          action: "ticket_bridge_to_telegram",
          meta: {
            ticket_id,
            ticket_message_id,
            telegram_user_id: tgUserId,
            telegram_message_id: sendResult.result?.message_id,
            has_media: hasObjectAttachments,
          },
        });

        return new Response(JSON.stringify({ success: true, telegram_message_id: sendResult.result?.message_id }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // ==========================================
      // SYNC EMOJI REACTION TO TELEGRAM
      // ==========================================
      case "sync_reaction": {
        const { ticket_message_id, emoji, remove: removeReaction } = payload;

        if (!ticket_message_id || !emoji) {
          return new Response(JSON.stringify({ ok: false, reason: "ticket_message_id and emoji required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Find mapping in ticket_telegram_sync
        const { data: syncRecord } = await supabase
          .from("ticket_telegram_sync")
          .select("telegram_message_id, ticket_id")
          .eq("ticket_message_id", ticket_message_id)
          .in("direction", ["to_telegram", "from_telegram"])
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (!syncRecord) {
          return new Response(JSON.stringify({ ok: false, reason: "no_tg_mapping" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get chat_id from ticket's telegram_user_id
        const { data: syncTicket } = await supabase
          .from("support_tickets")
          .select("telegram_user_id, profile_id")
          .eq("id", syncRecord.ticket_id)
          .single();

        if (!syncTicket?.telegram_user_id) {
          return new Response(JSON.stringify({ ok: false, reason: "no_chat_id" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get bot token
        let reactionBotToken: string | null = null;
        if (syncTicket.profile_id) {
          const { data: prof } = await supabase
            .from("profiles")
            .select("telegram_link_bot_id")
            .eq("id", syncTicket.profile_id)
            .single();
          if (prof?.telegram_link_bot_id) {
            const { data: bot } = await supabase
              .from("telegram_bots")
              .select("bot_token_encrypted")
              .eq("id", prof.telegram_link_bot_id)
              .single();
            reactionBotToken = bot?.bot_token_encrypted ?? null;
          }
        }
        if (!reactionBotToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          reactionBotToken = anyBot?.bot_token_encrypted ?? null;
        }

        if (!reactionBotToken) {
          return new Response(JSON.stringify({ ok: false, reason: "no_bot" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Call Telegram setMessageReaction
        const reactionPayload = {
          chat_id: syncTicket.telegram_user_id,
          message_id: syncRecord.telegram_message_id,
          reaction: removeReaction ? [] : [{ type: "emoji", emoji }],
        };

        try {
          const reactionResult = await telegramRequest(reactionBotToken, "setMessageReaction", reactionPayload);

          // STOP-guard: if Telegram doesn't support this method
          if (!reactionResult.ok) {
            const desc = reactionResult.description?.toLowerCase() || "";
            if (desc.includes("method not found") || desc.includes("bad request") || reactionResult.error_code === 400) {
              return new Response(JSON.stringify({ ok: false, reason: "not_supported" }), {
                headers: { ...corsHeaders, "Content-Type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ ok: false, reason: reactionResult.description }), {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }

          return new Response(JSON.stringify({ ok: true }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        } catch (reactionErr) {
          console.error("[sync_reaction] Error:", reactionErr);
          return new Response(JSON.stringify({ ok: false, reason: "not_supported" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }

      // ==========================================
      // BRIDGE TICKET NOTIFICATION (feedback-only)
      // ==========================================
      case "bridge_ticket_notification": {
        const { ticket_id, ticket_message_id, author_name } = payload;

        if (!ticket_id || !ticket_message_id) {
          return new Response(JSON.stringify({ ok: false, reason: "ticket_id and ticket_message_id required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Safe number conversion (bigint protection)
        const toNum = (v: any): number | null => {
          const n = Number(v);
          return Number.isFinite(n) ? n : null;
        };

        // Get ticket + telegram_user_id + user_id for fallback
        const { data: notifTicket, error: ticketErr } = await supabase
          .from("support_tickets")
          .select("telegram_user_id, profile_id, user_id")
          .eq("id", ticket_id)
          .maybeSingle();

        if (ticketErr || !notifTicket) {
          return new Response(JSON.stringify({ ok: false, reason: "ticket_not_found" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        let chatId: number | null = notifTicket.telegram_user_id
          ? toNum(notifTicket.telegram_user_id)
          : null;

        // Fallback: profiles.telegram_user_id
        if (chatId === null && notifTicket.user_id) {
          const { data: p, error: pErr } = await supabase
            .from("profiles")
            .select("telegram_user_id")
            .eq("user_id", notifTicket.user_id)
            .maybeSingle();
          if (!pErr && p?.telegram_user_id) {
            chatId = toNum(p.telegram_user_id);
          }
        }

        if (chatId === null) {
          return new Response(JSON.stringify({ ok: false, reason: "no_telegram_user_id" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Get training context for lesson title
        const { data: trainingCtx } = await supabase
          .from("ticket_training_context")
          .select("lesson_id, block_id")
          .eq("ticket_id", ticket_id)
          .maybeSingle();

        let lessonTitle = "Урок";
        if (trainingCtx?.lesson_id) {
          const { data: lesson } = await supabase
            .from("training_lessons")
            .select("title")
            .eq("id", trainingCtx.lesson_id)
            .single();
          if (lesson?.title) lessonTitle = lesson.title;
        }

        // Get message snippet + author info
        const { data: ticketMsg } = await supabase
          .from("ticket_messages")
          .select("message, attachments, author_name, author_type")
          .eq("id", ticket_message_id)
          .maybeSingle();

        const snippet = ticketMsg?.message
          ? ticketMsg.message.substring(0, 100) + (ticketMsg.message.length > 100 ? "…" : "")
          : (ticketMsg?.attachments && (ticketMsg.attachments as any[]).length > 0 ? "📎 Вложение" : "");

        const displayName =
          ticketMsg?.author_name ||
          (ticketMsg?.author_type === "support" ? "Поддержка" :
           ticketMsg?.author_type === "user" ? "Пользователь" :
           "Система");

        // Build notification text
        const notifText = `💬 Комментарий к уроку\n📖 ${lessonTitle}\nОт: ${displayName}${snippet ? `\n\n${snippet}` : ""}`;

        // Get bot token
        let notifBotToken: string | null = null;
        if (notifTicket.profile_id) {
          const { data: prof } = await supabase
            .from("profiles")
            .select("telegram_link_bot_id")
            .eq("id", notifTicket.profile_id)
            .single();
          if (prof?.telegram_link_bot_id) {
            const { data: bot } = await supabase
              .from("telegram_bots")
              .select("bot_token_encrypted")
              .eq("id", prof.telegram_link_bot_id)
              .single();
            notifBotToken = bot?.bot_token_encrypted ?? null;
          }
        }
        if (!notifBotToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          notifBotToken = anyBot?.bot_token_encrypted ?? null;
        }

        if (!notifBotToken) {
          return new Response(JSON.stringify({ ok: false, reason: "no_bot" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Determine app URL for button
        const appUrl = Deno.env.get("APP_URL") || Deno.env.get("SITE_URL") || "https://gorbova.lovable.app";

        const sendResult = await telegramRequest(notifBotToken, "sendMessage", {
          chat_id: chatId,
          text: notifText,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [[
              { text: "📖 Открыть тред", url: `${appUrl}/support/${ticket_id}` }
            ]],
          },
        });

        // Do NOT create ticket_telegram_sync — this is a notification, not a synced message
        console.log("[bridge_ticket_notification] sent:", sendResult.ok);

        return new Response(JSON.stringify({ ok: sendResult.ok }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // ==========================================
      // SYNC TELEGRAM REACTION (Admin → Telegram, contact center messages)
      // ==========================================
      case "sync_telegram_reaction": {
        const TELEGRAM_REACTION_EMOJI = new Set([
          '👍','👎','❤️','🔥','🥰','👏','😁','🤔','🤯','😱',
          '🤬','😢','🎉','🤩','🤮','💩','🙏','👌','🕊','🤡',
          '🥱','🥴','😍','🐳','❤️‍🔥','🌚','🌭','💯','🤣','⚡',
          '🍌','🏆','💔','🤨','😐','🍓','🍾','💋','🖕','😈',
          '😴','😭','🤓','👻','👨‍💻','👀','🎃','🙈','😇','😨',
          '🤝','✍️','🤗','🫡','🎅','🎄','☃️','💅','🤪','🗿',
          '🆒','💘','🙉','🦄','😘','💊','🙊','😎','👾','🤷‍♂️',
          '🤷','🤷‍♀️','😡',
        ]);
        // Telegram Bot API: non-premium bots can set max 1 reaction per message

        const { telegram_message_db_id, emoji, remove: removeReaction } = payload;

        if (!telegram_message_db_id || !emoji) {
          return new Response(JSON.stringify({ ok: false, reason: "telegram_message_db_id and emoji required" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Validate emoji against Telegram whitelist
        if (!TELEGRAM_REACTION_EMOJI.has(emoji)) {
          console.log(`[sync_telegram_reaction] emoji_not_supported: ${emoji}`);
          return new Response(JSON.stringify({ ok: false, reason: "emoji_not_supported" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Find the telegram_messages row to get message_id (Telegram int) and user_id
        const { data: tgMsg, error: tgMsgErr } = await supabase
          .from("telegram_messages")
          .select("message_id, user_id, telegram_user_id, bot_id")
          .eq("id", telegram_message_db_id)
          .single();

        if (tgMsgErr || !tgMsg?.message_id) {
          return new Response(JSON.stringify({ ok: false, reason: "message_not_found" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // chat_id for private messages is the telegram_user_id
        const chatIdForReaction = tgMsg.telegram_user_id;

        // Get bot token - prefer the bot_id from the message, then profile, then any active
        let syncBotToken: string | null = null;
        if (tgMsg.bot_id) {
          const { data: bot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("id", tgMsg.bot_id)
            .eq("status", "active")
            .single();
          syncBotToken = bot?.bot_token_encrypted ?? null;
        }
        if (!syncBotToken && payload.support_bot_id) {
          return new Response(JSON.stringify({ ok: false, reason: "support_bot_unavailable" }), {
            status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        if (!syncBotToken) {
          const { data: prof } = await supabase
            .from("profiles")
            .select("telegram_link_bot_id")
            .eq("user_id", tgMsg.user_id)
            .single();
          if (prof?.telegram_link_bot_id) {
            const { data: bot } = await supabase
              .from("telegram_bots")
              .select("bot_token_encrypted")
              .eq("id", prof.telegram_link_bot_id)
              .eq("status", "active")
              .single();
            syncBotToken = bot?.bot_token_encrypted ?? null;
          }
        }
        if (!syncBotToken) {
          const { data: anyBot } = await supabase
            .from("telegram_bots")
            .select("bot_token_encrypted")
            .eq("status", "active")
            .limit(1)
            .single();
          syncBotToken = anyBot?.bot_token_encrypted ?? null;
        }

        if (!syncBotToken) {
          return new Response(JSON.stringify({ ok: false, reason: "no_bot" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Telegram Bot API: non-premium bots can set max 1 reaction per message
        // So we send 0 or 1 reaction, not an array of multiple
        let finalReaction: Array<{type: string; emoji: string}> = [];

        if (removeReaction) {
          // Preserve the latest currently authorized operator, not a customer's
          // Telegram reaction. Historical actor origin is not stored here.
          try {
            const latestEmoji = await latestOperatorReaction(supabase, telegram_message_db_id, TELEGRAM_REACTION_EMOJI);
            if (latestEmoji) finalReaction = [{ type: 'emoji', emoji: latestEmoji }];
          } catch (error) {
            console.error('[sync_telegram_reaction] Aggregation unknown:', error);
            return new Response(JSON.stringify({ ok: false, reason: 'reaction_aggregation_unknown' }), {
              status: 500,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          // else: finalReaction stays [] → clears bot reaction in Telegram
        } else {
          // Adding: send the clicked emoji as the single bot reaction
          finalReaction = [{ type: 'emoji', emoji }];
        }

        const finalEmoji = finalReaction.length ? finalReaction[0].emoji : null;

        console.log(
          `[sync_telegram_reaction] tg_msg_id=${tgMsg.message_id} chat_id=${chatIdForReaction} ` +
          `clicked=${emoji} remove=${!!removeReaction} finalEmoji=${finalEmoji}`
        );

        const syncReactionPayload = {
          chat_id: chatIdForReaction,
          message_id: tgMsg.message_id,
          reaction: finalReaction,
        };

        try {
          const syncResult = await telegramRequest(syncBotToken, "setMessageReaction", syncReactionPayload);

          if (!syncResult.ok) {
            const isInvalid = (syncResult.description || '').includes('REACTION_INVALID');
            console.error(
              `[sync_telegram_reaction] Telegram error: ${syncResult.description} ` +
              `error_code=${syncResult.error_code} finalEmoji=${finalEmoji}`
            );
            return new Response(JSON.stringify({
              ok: false,
              reason: isInvalid ? 'reaction_invalid' : (syncResult.description || 'telegram_error'),
            }), {
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }

          console.log(`[sync_telegram_reaction] OK, msg_id=${tgMsg.message_id} finalEmoji=${finalEmoji}`);
          return new Response(JSON.stringify({ ok: true, finalEmoji }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        } catch (syncErr) {
          console.error("[sync_telegram_reaction] Error:", syncErr);
          return new Response(JSON.stringify({ ok: false, reason: "sync_error" }), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }

      default:
        return new Response(JSON.stringify({ error: "Unknown action" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
    }
  } catch (error) {
    console.error("Error:", error);
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
})(req);
});
