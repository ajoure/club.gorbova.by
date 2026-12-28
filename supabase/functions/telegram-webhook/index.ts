import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { handleFunnelCallback } from '../_shared/telegram-funnel.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { classifyBusinessMessage } from '../_shared/telegram-business.ts';
import { persistMonitoredTelegramMessage } from '../_shared/telegram-monitoring.ts';
import { hasCommercialAccess } from '../_shared/accessValidation.ts';
import { CB21_RELEASE_DIGEST } from '../_shared/cb21-release.ts';
import { handleQuestionnaireBonusJoin } from './questionnaire-bonus.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-cron-secret, x-internal-key, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

interface TelegramUpdate {
  update_id: number;
  business_connection?: {
    id: string;
    user: { id: number; first_name: string; last_name?: string; username?: string };
    user_chat_id: number;
    date: number;
    can_reply?: boolean;
    is_enabled: boolean;
    rights?: Record<string, unknown>;
  };
  business_message?: Record<string, any>;
  edited_business_message?: Record<string, any>;
  deleted_business_messages?: {
    business_connection_id: string;
    chat: { id: number; type: string };
    message_ids: number[];
  };
  message?: {
    message_id: number;
    from: { id: number; is_bot: boolean; first_name: string; last_name?: string; username?: string };
    chat: { id: number; type: string; title?: string };
    date: number;
    text?: string;
    caption?: string;
    photo?: object[];
    video?: object;
    document?: object;
    reply_to_message?: { message_id: number };
  };
  message_reaction?: {
    chat: { id: number; type: string };
    message_id: number;
    user?: { id: number; first_name?: string; last_name?: string; username?: string };
    actor_chat?: { id: number };
    date: number;
    old_reaction: Array<{ type: string; emoji?: string; custom_emoji_id?: string }>;
    new_reaction: Array<{ type: string; emoji?: string; custom_emoji_id?: string }>;
  };
  my_chat_member?: {
    chat: { id: number; title?: string; type: string };
    from: { id: number };
    new_chat_member: { status: string; user: { id: number } };
  };
  chat_member?: {
    chat: { id: number; title?: string; type: string };
    from: { id: number };
    old_chat_member: { status: string; user: { id: number; first_name?: string; last_name?: string; username?: string } };
    new_chat_member: { status: string; user: { id: number; first_name?: string; last_name?: string; username?: string } };
    invite_link?: { invite_link: string; name?: string; creator?: { id: number } };
    date: number;
  };
  chat_join_request?: {
    chat: { id: number; title?: string; type: string };
    from: { id: number; first_name: string; last_name?: string; username?: string };
    user_chat_id: number;
    date: number;
    invite_link?: { invite_link: string; name?: string; creator?: { id: number } };
  };
}

// Club branding
const CLUB_LOGO_URL = 'https://gorbova.lovable.app/images/club-logo.png';

const MESSAGES = {
  welcome: `👋 <b>Добро пожаловать в клуб «Буква закона»!</b>\n\nЗдесь вы найдёте материалы, продукты и поддержку по вопросам бизнеса и законодательства.\n\nЧерез меня вы получите доступ к закрытому каналу и чату клуба ✨`,
  accessGranted: `✅ <b>Всё отлично!</b>\n\nВаша подписка активна, я уже открыл вам доступ 🙌\n\nДобро пожаловать в клуб «Буква закона» 💙`,
  accessWithLinks: `✅ <b>Подписка активна!</b>\n\nЯ подготовил для вас доступ в клуб «Буква закона».\n⚠️ Ссылки одноразовые — лучше открыть сразу.`,
  noSubscription: `🔒 <b>Доступ закрыт</b>\n\nСейчас у вас нет активной подписки, поэтому я не могу добавить вас в клуб.\n\nКак только подписка будет оформлена — доступ появится автоматически 💫`,
  notLinked: `🤝 <b>Давайте познакомимся</b>\n\nЧтобы я мог добавить вас в чат и канал, нужно связать ваш Telegram с аккаунтом клуба.\n\nПросто нажмите кнопку ниже 👇`,
  linkSuccess: `✅ <b>Telegram успешно привязан!</b>\n\nТеперь я могу управлять вашим доступом к клубу «Буква закона».`,
  linkExpired: `❌ <b>Ссылка устарела</b>\n\nЭта ссылка для привязки уже не действует.\n\nПожалуйста, сгенерируйте новую в личном кабинете.`,
  alreadyLinked: `ℹ️ Этот Telegram уже привязан к другому аккаунту.\n\nЕсли это ошибка — обратитесь к администратору.`,
  joinApproved: `✅ <b>Заявка одобрена!</b>\n\nДобро пожаловать в клуб «Буква закона» 💙`,
  joinDeclined: `❌ <b>Заявка отклонена</b>\n\nУ вас нет активного доступа в клуб.\n\nОформите подписку, чтобы получить доступ 👇`,
  error: `⚠️ <b>Что-то пошло не так</b>\n\nПопробуйте чуть позже или напишите администратору 💬`,
};

// ============================================================
// AUDIT-SHAPE MODE (add-only, fail-closed)
// ----------------------------------------------------------------
// Activated ONLY when ALL three conditions are true:
//   1) Request header `x-audit-shape-secret` equals env AUDIT_SHAPE_SECRET (non-empty)
//   2) Request body contains object field `_audit_shape_meta`
//   3) AUDIT_SHAPE_SECRET env is set
// While active:
//   - All Telegram HTTP calls (api.telegram.org, helpers, anywhere) become no-ops
//     returning { ok: true, result: { audit_shape: true, method, params } }.
//   - All Supabase mutations (insert/update/upsert/delete/storage/rpc) become no-ops
//     EXCEPT inserts into the canonical audit table `telegram_access_audit`.
//   - Audit inserts are forced to carry meta.test=true, meta.dry_run=true,
//     meta.source='audit_shape_runtime'.
// Without a valid mode, behaviour is byte-for-byte identical to before.
// ============================================================
const AUDIT_SHAPE_ALLOWED_AUDIT_TABLE = 'telegram_access_audit';
let __AUDIT_SHAPE_ACTIVE = false;
let __AUDIT_SHAPE_META: Record<string, unknown> | null = null;
const __auditShapeBlockedCalls: Array<{ kind: string; detail: unknown }> = [];

function isAuditShapeActive(): boolean {
  return __AUDIT_SHAPE_ACTIVE === true;
}

function recordAuditShapeBlock(kind: string, detail: unknown) {
  if (__auditShapeBlockedCalls.length < 200) {
    __auditShapeBlockedCalls.push({ kind, detail });
  }
}

function makeAuditShapeTelegramResponse(method: string, params: unknown) {
  return {
    ok: true,
    result: {
      audit_shape: true,
      method,
      params,
      message: 'audit_shape_runtime: telegram call suppressed',
    },
  };
}

// Wrapped Supabase client. All read paths are unchanged; write paths are gated.
function wrapSupabaseForAuditShape(realClient: any) {
  const blockChain = (table: string, op: string) => {
    recordAuditShapeBlock('supabase_mutation', { table, op });
    return Promise.resolve({ data: null, error: null, status: 200, statusText: 'audit_shape_noop', count: null });
  };
  const makeNoopBuilder = (table: string, op: string) => {
    const builder: any = {};
    const chainable = ['select', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'or', 'match', 'order', 'limit', 'single', 'maybeSingle', 'returns'];
    for (const m of chainable) builder[m] = () => builder;
    builder.then = (resolve: any) => resolve({ data: null, error: null, status: 200, statusText: 'audit_shape_noop', count: null });
    builder.__auditShapeNoop = true;
    // Terminal awaits resolve via .then
    return builder;
  };

  return new Proxy(realClient, {
    get(target, prop, receiver) {
      if (prop === 'from') {
        return (table: string) => {
          const realQb = target.from(table);
          if (table === AUDIT_SHAPE_ALLOWED_AUDIT_TABLE) {
            // Allow audit writes, but force meta fields on insert
            return new Proxy(realQb, {
              get(qbTarget, qbProp, qbRecv) {
                if (qbProp === 'insert') {
                  return (rows: any) => {
                    const stamp = (row: any) => {
                      const meta = (row && typeof row === 'object' && row.meta && typeof row.meta === 'object') ? row.meta : {};
                      return {
                        ...row,
                        meta: { ...meta, test: true, dry_run: true, source: 'audit_shape_runtime' },
                      };
                    };
                    const stamped = Array.isArray(rows) ? rows.map(stamp) : stamp(rows);
                    return qbTarget.insert(stamped);
                  };
                }
                return Reflect.get(qbTarget, qbProp, qbRecv);
              },
            });
          }
          // Non-audit table: wrap mutators as no-ops, leave reads intact
          return new Proxy(realQb, {
            get(qbTarget, qbProp, qbRecv) {
              if (qbProp === 'insert' || qbProp === 'update' || qbProp === 'upsert' || qbProp === 'delete') {
                return (..._args: any[]) => {
                  recordAuditShapeBlock('supabase_mutation', { table, op: String(qbProp) });
                  return makeNoopBuilder(table, String(qbProp));
                };
              }
              return Reflect.get(qbTarget, qbProp, qbRecv);
            },
          });
        };
      }
      if (prop === 'rpc') {
        return (fn: string, args: any) => {
          recordAuditShapeBlock('supabase_rpc', { fn, args });
          return Promise.resolve({ data: null, error: null, status: 200, statusText: 'audit_shape_noop' });
        };
      }
      if (prop === 'storage') {
        const realStorage = target.storage;
        return new Proxy(realStorage, {
          get(stTarget, stProp) {
            if (stProp === 'from') {
              return (bucket: string) => {
                const realBucket = stTarget.from(bucket);
                return new Proxy(realBucket, {
                  get(bkTarget, bkProp) {
                    if (bkProp === 'upload' || bkProp === 'remove' || bkProp === 'move' || bkProp === 'copy' || bkProp === 'createSignedUrl') {
                      return (..._args: any[]) => {
                        recordAuditShapeBlock('storage_mutation', { bucket, op: String(bkProp) });
                        return Promise.resolve({ data: null, error: null });
                      };
                    }
                    return Reflect.get(bkTarget, bkProp);
                  },
                });
              };
            }
            return Reflect.get(stTarget, stProp);
          },
        });
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

async function telegramRequest(botToken: string, method: string, params: Record<string, unknown>) {
  if (isAuditShapeActive()) {
    recordAuditShapeBlock('telegram_api', { method, params });
    return makeAuditShapeTelegramResponse(method, params);
  }
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return response.json();
}

// Audit-shape aware fetch for direct api.telegram.org calls (photos, getFile, file/).
async function telegramFetch(input: string, init?: RequestInit): Promise<Response> {
  if (isAuditShapeActive() && /api\.telegram\.org/.test(input)) {
    recordAuditShapeBlock('telegram_fetch', { url: input });
    const body = JSON.stringify({ ok: true, result: { audit_shape: true, url: input } });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return fetch(input, init);
}

async function sendMessage(botToken: string, chatId: number, text: string, replyMarkup?: object) {
  const body: Record<string, unknown> = { chat_id: chatId, text, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return telegramRequest(botToken, 'sendMessage', body);
}

// Send photo with caption - for branded welcome messages
async function sendPhotoWithCaption(botToken: string, chatId: number, photoUrl: string, caption: string, replyMarkup?: object) {
  const body: Record<string, unknown> = { 
    chat_id: chatId, 
    photo: photoUrl, 
    caption, 
    parse_mode: 'HTML' 
  };
  if (replyMarkup) body.reply_markup = replyMarkup;
  return telegramRequest(botToken, 'sendPhoto', body);
}

function getSiteUrl(): string {
  return Deno.env.get('SITE_URL') || 'https://club.gorbova.by';
}

// Fetch and save Telegram profile photo
async function fetchAndSaveTelegramPhoto(
  supabase: any,
  botToken: string,
  telegramUserId: number,
  userId: string
): Promise<string | null> {
  try {
    const photosResponse = await telegramFetch(
      `https://api.telegram.org/bot${botToken}/getUserProfilePhotos?user_id=${telegramUserId}&limit=1`
    );
    const photosData = await photosResponse.json();

    if (!photosData.ok || !photosData.result?.photos?.[0]?.[0]) {
      console.log('No profile photo found for user', telegramUserId);
      return null;
    }

    const photo = photosData.result.photos[0][0];
    const fileId = photo.file_id;

    const fileResponse = await telegramFetch(
      `https://api.telegram.org/bot${botToken}/getFile?file_id=${fileId}`
    );
    const fileData = await fileResponse.json();

    if (!fileData.ok || !fileData.result?.file_path) {
      console.log('Failed to get file path');
      return null;
    }

    const photoUrl = `https://api.telegram.org/file/bot${botToken}/${fileData.result.file_path}`;
    const photoResponse = await telegramFetch(photoUrl);
    const photoBlob = await photoResponse.arrayBuffer();

    const fileName = `avatars/${userId}_telegram_${Date.now()}.jpg`;
    const { error: uploadError } = await supabase.storage
      .from('avatars')
      .upload(fileName, photoBlob, {
        contentType: 'image/jpeg',
        upsert: true,
      });

    if (uploadError) {
      console.error('Failed to upload photo:', uploadError);
      return null;
    }

    const { data: urlData } = supabase.storage
      .from('avatars')
      .getPublicUrl(fileName);

    const avatarUrl = urlData?.publicUrl;

    if (avatarUrl) {
      await supabase
        .from('profiles')
        .update({ avatar_url: avatarUrl })
        .eq('user_id', userId);
    }

    return avatarUrl;
  } catch (error) {
    console.error('Error fetching Telegram photo:', error);
    return null;
  }
}

// Log audit event
async function logAudit(supabase: any, event: any) {
  await supabase.from('telegram_access_audit').insert(event);
}

function telegramHtmlToPlainText(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function persistAutomatedOutboundMessage(
  supabase: any,
  params: {
    sendResult: any;
    userId: string | null;
    telegramUserId: number;
    botId: string;
    text: string;
    source: string;
    replyMarkup?: object;
  },
) {
  if (!params.userId || !params.sendResult?.ok || !params.sendResult?.result?.message_id) return;

  const { error } = await supabase.from('telegram_messages').insert({
    user_id: params.userId,
    telegram_user_id: params.telegramUserId,
    bot_id: params.botId,
    direction: 'outgoing',
    message_text: telegramHtmlToPlainText(params.text),
    message_id: params.sendResult.result.message_id,
    status: 'sent',
    is_read: true,
    message_origin: 'bot_automation',
    meta: {
      automated: true,
      source: params.source,
      reply_markup: params.replyMarkup || null,
    },
  });

  if (error) {
    console.error('[WEBHOOK] Automated outbound persistence failed', {
      source: params.source,
      telegram_user_id: params.telegramUserId,
      error,
    });
  }
}

// ==========================================
// AI SUPPORT INTEGRATION HELPER
// ==========================================
interface AIInvokeParams {
  telegramUserId: number;
  messageText: string;
  botId: string;
  messageId: number;
  botToken: string;
  chatId: number;
  profileUserId: string;
}

async function invokeAISupport(supabase: any, params: AIInvokeParams) {
  try {
    // Check if AI is enabled for this bot (master switch + auto_reply)
    const { data: settings } = await supabase
      .from('ai_bot_settings')
      .select('bot_enabled, toggles, hold_ai_when_handoff_open')
      .eq('bot_id', params.botId)
      .maybeSingle();
    
    // Master switch: bot_enabled
    if (settings?.bot_enabled === false) {
      console.log('[AI Support] Bot disabled via master switch for bot', params.botId);
      return; // Входящие сообщения уже сохранены в БД, просто не отвечаем
    }
    
    const toggles = settings?.toggles;
    if (!toggles?.auto_reply_enabled) {
      console.log('[AI Support] Auto-reply disabled for bot', params.botId);
      return;
    }
    
    // Check if hold_ai_when_handoff_open is enabled
    const holdAiWhenHandoff = settings?.hold_ai_when_handoff_open ?? true;
    
    // Check for active handoff
    const { data: activeHandoff } = await supabase
      .from('ai_handoffs')
      .select('id')
      .eq('telegram_user_id', params.telegramUserId)
      .eq('bot_id', params.botId)
      .in('status', ['open', 'waiting_human'])
      .maybeSingle();
    
    if (activeHandoff) {
      console.log('[AI Support] Active handoff exists, skipping AI');
      return;
    }
    
    // Invoke telegram-ai-support function
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    
    const response = await fetch(`${supabaseUrl}/functions/v1/telegram-ai-support`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${supabaseServiceKey}`,
      },
      body: JSON.stringify({
        telegramUserId: params.telegramUserId,
        messageText: params.messageText,
        botId: params.botId,
        messageId: params.messageId,
        chatId: params.chatId,
      }),
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error('[AI Support] Function error:', response.status, errorText);
      return;
    }
    
    const data = await response.json();
    console.log('[AI Support] Response:', JSON.stringify(data));
    
    // Send reply if AI generated one
    if (data?.reply) {
      const sendResult = await sendMessage(params.botToken, params.chatId, data.reply);
      console.log('[AI Support] Message sent:', sendResult?.ok);
      
      // Save outgoing AI message to telegram_messages
      if (sendResult?.ok && sendResult?.result?.message_id) {
        await supabase.from('telegram_messages').insert({
          user_id: params.profileUserId,
          telegram_user_id: params.telegramUserId,
          bot_id: params.botId,
          direction: 'outgoing',
          message_text: data.reply,
          message_id: sendResult.result.message_id,
          status: 'sent',
          meta: {
            ai_generated: true,
            intent: data.intent,
            confidence: data.confidence,
            used_tools: data.used_tools,
          },
        });
      }
    }
  } catch (err) {
    console.error('[AI Support] Error:', err);
  }
}

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  // Reset audit-shape state per invocation (fail-closed)
  __AUDIT_SHAPE_ACTIVE = false;
  __AUDIT_SHAPE_META = null;
  __auditShapeBlockedCalls.length = 0;

  try {
    const webhookSecret = Deno.env.get('TELEGRAM_WEBHOOK_SECRET') || '';
    const suppliedWebhookSecret = req.headers.get('x-telegram-bot-api-secret-token') || '';
    // This function deliberately has verify_jwt = false because Telegram cannot
    // send a Supabase JWT. Never turn that into an unsigned public write path:
    // both a configured secret and an exact provider header are required.
    if (!webhookSecret || suppliedWebhookSecret !== webhookSecret) {
      return new Response(JSON.stringify({ ok: false, error: 'invalid_webhook_secret' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if (req.method === 'GET' && new URL(req.url).searchParams.get('health') === 'cb21') {
      return new Response(JSON.stringify({ release_digest: CB21_RELEASE_DIGEST }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const realSupabase = createClient(supabaseUrl, supabaseServiceKey);
    let supabase: any = realSupabase;

    const url = new URL(req.url);
    const botId = url.searchParams.get('bot_id');

    // Read body ONCE (audit-shape detection needs body, classic flow needs body)
    const rawBody: any = await req.json().catch(() => null);

    // -------- Audit-shape detection (fail-closed) --------
    const auditShapeSecretEnv = Deno.env.get('AUDIT_SHAPE_SECRET') || '';
    const auditShapeHeader = req.headers.get('x-audit-shape-secret') || '';
    const hasAuditMeta = !!(rawBody && typeof rawBody === 'object' && rawBody._audit_shape_meta && typeof rawBody._audit_shape_meta === 'object');
    const headerProvided = auditShapeHeader.length > 0;
    const requestedAuditShape = hasAuditMeta || headerProvided;
    let auditShapeRunId: string | null = null;

    if (requestedAuditShape) {
      const secretOk = auditShapeSecretEnv.length > 0 && auditShapeHeader === auditShapeSecretEnv;
      const allOk = secretOk && hasAuditMeta;
      const meta = (rawBody && rawBody._audit_shape_meta) || {};
      const scenario = typeof meta?.scenario === 'string' ? meta.scenario : null;
      const actorUserId = typeof meta?.actor_user_id === 'string' ? meta.actor_user_id : null;

      // Log run attempt via REAL (unwrapped) client — even on denial.
      try {
        const { data: runRow } = await realSupabase
          .from('telegram_audit_shape_runs')
          .insert({
            actor_user_id: actorUserId || '00000000-0000-0000-0000-000000000000',
            scenario: scenario || 'INVITE_USED', // CHECK constraint allows only known scenarios
            status: allOk ? 'ok' : 'denied',
            meta: {
              reason: allOk ? 'accepted' : (secretOk ? 'missing_audit_meta' : 'bad_or_missing_secret'),
              had_header: headerProvided,
              had_audit_meta: hasAuditMeta,
              bot_id: botId,
              raw_meta: meta,
            },
          })
          .select('id')
          .single();
        auditShapeRunId = runRow?.id || null;
      } catch (logErr) {
        console.error('[audit-shape] failed to record run', logErr);
      }

      if (!allOk) {
        return new Response(JSON.stringify({
          ok: false,
          error: 'audit_shape_denied',
          reason: secretOk ? 'missing_audit_meta' : 'bad_or_missing_secret',
          run_id: auditShapeRunId,
        }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      __AUDIT_SHAPE_ACTIVE = true;
      __AUDIT_SHAPE_META = meta;
      supabase = wrapSupabaseForAuditShape(realSupabase);
      console.log('[audit-shape] ACTIVE', { scenario, actorUserId, runId: auditShapeRunId });
    }
    // -----------------------------------------------------

    if (!botId) {
      // Healthcheck / monitoring pings may call webhook without bot_id.
      if (rawBody && typeof rawBody === 'object' && rawBody.ping === true) {
        return new Response(JSON.stringify({ ok: true, pong: true }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      console.error('No bot_id provided');
      return new Response(JSON.stringify({ ok: false, error: 'No bot_id' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { data: bot, error: botError } = await supabase
      .from('telegram_bots')
      .select('*')
      .eq('id', botId)
      .eq('status', 'active')
      .maybeSingle();

    if (botError) {
      console.error('Bot query error:', botError);
      return new Response(JSON.stringify({ ok: false, error: 'db_error' }), {
        status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (!bot) {
      console.error('Bot not found for id:', botId);
      return new Response(JSON.stringify({ ok: false, error: 'bot_not_found' }), {
        status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const botToken = bot.bot_token_encrypted;
    // The provider secret and exact active bot have already been verified above.
    const funnelCallback = await handleFunnelCallback(supabase,botId!,rawBody,{supabaseUrl,botToken});
    if(funnelCallback.handled) return new Response(JSON.stringify({ok:true,state:funnelCallback.state}),{headers:{...corsHeaders,'Content-Type':'application/json'}});

    const update: TelegramUpdate = rawBody as TelegramUpdate;

    // Also recognize retries of messages written before update_id instrumentation.
    // Telegram message_id is scoped to its chat, not globally to the bot.
    if (update.message?.chat.type === 'private') {
      const { data: existingMessage, error: lookupError } = await supabase.from('telegram_messages')
        .select('id').eq('bot_id', botId).eq('telegram_user_id', update.message.chat.id)
        .eq('message_id', update.message.message_id).eq('direction', 'incoming').eq('transport', 'bot')
        .limit(1).maybeSingle();
      if (lookupError) throw new Error('telegram_message_dedupe_lookup_failed');
      if (existingMessage) {
        return new Response(JSON.stringify({ ok: true, duplicate: true }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Persist configured group/channel messages before command side effects.
    // A failed archive write throws and returns 500, allowing Telegram to retry.
    const monitored = await persistMonitoredTelegramMessage(supabase, botId, rawBody);
    if (monitored.handled) {
      await supabase.from('audit_logs').insert({
        actor_type: 'system', actor_user_id: null, actor_label: 'telegram-webhook',
        action: 'telegram_monitoring_received',
        meta: { bot_id: botId, update_id: update.update_id, saved: monitored.saved,
          kind: rawBody.channel_post ? 'channel_post' : rawBody.edited_channel_post ? 'edited_channel_post' : 'group_message' },
      });
    }

    if (update.business_connection || update.business_message || update.edited_business_message || update.deleted_business_messages) {
      console.log('[BUSINESS] update received', {
        update_id: update.update_id,
        kind: update.business_connection ? 'business_connection'
          : update.business_message ? 'business_message'
          : update.edited_business_message ? 'edited_business_message'
          : 'deleted_business_messages',
      });
    } else {
      console.log('Telegram update:', JSON.stringify(update, null, 2));
    }

    // ==========================================
    // Telegram Business / Secretary Mode
    // ==========================================
    if (update.business_connection) {
      const connection = update.business_connection;
      const connectedAt = new Date(connection.date * 1000).toISOString();
      const { error: connectionError } = await supabase
        .from('telegram_business_connections')
        .upsert({
          bot_id: botId,
          connection_id: connection.id,
          business_user_id: connection.user.id,
          user_chat_id: connection.user_chat_id,
          first_name: connection.user.first_name || null,
          last_name: connection.user.last_name || null,
          username: connection.user.username || null,
          can_reply: connection.can_reply === true || (connection.rights as any)?.can_reply === true,
          is_enabled: connection.is_enabled,
          rights: connection.rights || {},
          connected_at: connectedAt,
          last_event_at: new Date().toISOString(),
          disconnected_at: connection.is_enabled ? null : new Date().toISOString(),
          last_error: null,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'bot_id,connection_id' });

      if (connectionError) {
        console.error('[BUSINESS] connection upsert failed', connectionError);
        return new Response(JSON.stringify({ ok: false, error: 'business_connection_persist_failed' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      await supabase.from('audit_logs').insert({
        actor_type: 'system',
        actor_label: 'telegram-webhook',
        action: connection.is_enabled ? 'telegram.business.connected' : 'telegram.business.disconnected',
        meta: { bot_id: botId, connection_id: connection.id, business_user_id: connection.user.id },
      });

      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const businessMessage = update.business_message || update.edited_business_message;
    if (businessMessage) {
      const connectionId = String(businessMessage.business_connection_id || '');
      if (!connectionId) {
        return new Response(JSON.stringify({ ok: false, error: 'business_connection_id_missing' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      let { data: connection } = await supabase
        .from('telegram_business_connections')
        .select('id, business_user_id, is_enabled')
        .eq('bot_id', botId)
        .eq('connection_id', connectionId)
        .maybeSingle();

      if (!connection) {
        // The account may have been connected before this deployment enabled
        // business_connection updates. Recover the authoritative snapshot from
        // Telegram instead of dropping the first customer message.
        const recovered = await telegramRequest(botToken, 'getBusinessConnection', {
          business_connection_id: connectionId,
        });
        const rc = recovered?.result;
        if (!recovered?.ok || !rc?.user?.id) {
          console.warn('[BUSINESS] unable to recover connection snapshot', { botId, connectionId, recovered });
          return new Response(JSON.stringify({ ok: false, error: 'business_connection_unknown' }), {
            status: 409,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { data: recoveredRow, error: recoverError } = await supabase
          .from('telegram_business_connections')
          .upsert({
            bot_id: botId,
            connection_id: rc.id,
            business_user_id: rc.user.id,
            user_chat_id: rc.user_chat_id,
            first_name: rc.user.first_name || null,
            last_name: rc.user.last_name || null,
            username: rc.user.username || null,
            can_reply: rc.can_reply === true || rc.rights?.can_reply === true,
            is_enabled: rc.is_enabled !== false,
            rights: rc.rights || {},
            last_event_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }, { onConflict: 'bot_id,connection_id' })
          .select('id, business_user_id, is_enabled')
          .single();
        if (recoverError || !recoveredRow) {
          console.error('[BUSINESS] recovered connection persist failed', recoverError);
          return new Response(JSON.stringify({ ok: false, error: 'business_connection_recovery_failed' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        connection = recoveredRow;
      }

      const { isOwnerMessage, remote, telegramUserId } = classifyBusinessMessage(
        businessMessage,
        connection.business_user_id,
      );
      if (telegramUserId === null) {
        return new Response(JSON.stringify({ ok: false, error: 'business_peer_missing' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      let { data: profile } = await supabase
        .from('profiles')
        .select('id, user_id')
        .eq('telegram_user_id', telegramUserId)
        .maybeSingle();

      if (!profile) {
        const firstName = String(remote?.first_name || '').trim() || null;
        const lastName = String(remote?.last_name || '').trim() || null;
        const username = String(remote?.username || '').trim() || null;
        const fullName = [firstName, lastName].filter(Boolean).join(' ')
          || (username ? `@${username}` : `Telegram ${telegramUserId}`);
        const { data: guest, error: guestError } = await supabase
          .from('profiles')
          .insert({
            user_id: null,
            source: 'telegram_bot',
            telegram_user_id: telegramUserId,
            telegram_username: username,
            first_name: firstName,
            last_name: lastName,
            full_name: fullName,
            telegram_link_bot_id: botId,
            telegram_link_status: 'guest',
            telegram_linked_at: new Date().toISOString(),
          })
          .select('id, user_id')
          .single();
        if (guestError) {
          console.error('[BUSINESS] guest creation failed', guestError);
          return new Response(JSON.stringify({ ok: false, error: 'business_contact_create_failed' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        profile = guest;
      }

      const effectiveUserId = profile.user_id || profile.id;
      const msgAny = businessMessage as any;
      const file = msgAny.photo?.length ? msgAny.photo[msgAny.photo.length - 1]
        : msgAny.video || msgAny.video_note || msgAny.audio || msgAny.voice || msgAny.document || msgAny.sticker || null;
      const fileType = msgAny.photo?.length ? 'photo'
        : msgAny.video ? 'video'
        : msgAny.video_note ? 'video_note'
        : msgAny.audio ? 'audio'
        : msgAny.voice ? 'voice'
        : msgAny.document ? 'document'
        : msgAny.sticker ? 'sticker'
        : null;
      const isConnectedBotEcho = isOwnerMessage && bot.bot_id != null && String(msgAny.sender_business_bot?.id || '') === String(bot.bot_id);
      const messageOrigin = isOwnerMessage ? (isConnectedBotEcho ? 'bot_automation' : 'owner_manual') : 'client';
      const messageRow = {
        user_id: effectiveUserId,
        telegram_user_id: telegramUserId,
        bot_id: botId,
        direction: isOwnerMessage ? 'outgoing' : 'incoming',
        message_text: msgAny.text || msgAny.caption || null,
        message_id: msgAny.message_id,
        reply_to_message_id: msgAny.reply_to_message?.message_id || null,
        status: 'sent',
        is_read: isOwnerMessage,
        transport: 'business',
        business_connection_id: connectionId,
        business_account_id: connection.id,
        message_origin: messageOrigin,
        meta: {
          source: 'telegram_business',
          message_origin: messageOrigin,
          edited: !!update.edited_business_message,
          sender_business_bot_id: msgAny.sender_business_bot?.id || null,
          file_type: fileType,
          file_name: msgAny.document?.file_name || null,
          file_id: file?.file_id || null,
          upload_status: file?.file_id ? 'pending' : null,
          raw: msgAny,
        },
      };

      if (update.edited_business_message) {
        const { data: existingMessage } = await supabase
          .from('telegram_messages')
          .select('id, meta')
          .eq('bot_id', botId)
          .eq('business_connection_id', connectionId)
          .eq('telegram_user_id', telegramUserId)
          .eq('message_id', msgAny.message_id)
          .maybeSingle();
        const editMutation = existingMessage?.id
          ? supabase
              .from('telegram_messages')
              .update({
                message_text: messageRow.message_text,
                meta: { ...(existingMessage.meta || {}), ...messageRow.meta, edited: true,
                  storage_bucket:null,storage_path:null,uploaded_file_id:null },
              })
              .eq('id', existingMessage.id)
          : supabase
              .from('telegram_messages')
              .upsert(messageRow, {
                onConflict: 'bot_id,business_connection_id,telegram_user_id,message_id',
                ignoreDuplicates: false,
              });
        const { data: editedMessage, error: editError } = await editMutation.select('id').maybeSingle();
        if (editError) console.error('[BUSINESS] edit sync failed', editError);
        if (!editError && editedMessage?.id && file?.file_id) {
          await supabase.from('media_jobs').insert({message_db_id:editedMessage.id,user_id:effectiveUserId,
            bot_id:botId,telegram_file_id:file.file_id,file_type:fileType,file_name:msgAny.document?.file_name || null});
        }
      } else {
        const { data: inserted, error: insertError } = await supabase
          .from('telegram_messages')
          .upsert(messageRow, {
            onConflict: 'bot_id,business_connection_id,telegram_user_id,message_id',
            ignoreDuplicates: true,
          })
          .select('id')
          .maybeSingle();
        if (insertError) {
          console.error('[BUSINESS] message persist failed', insertError);
          return new Response(JSON.stringify({ ok: false, error: 'business_message_persist_failed' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        if (inserted?.id && file?.file_id) {
          await supabase.from('media_jobs').insert({
            message_db_id: inserted.id,
            user_id: effectiveUserId,
            bot_id: botId,
            telegram_file_id: file.file_id,
            file_type: fileType,
            file_name: msgAny.document?.file_name || null,
          });
        }
      }

      // A manual reply from the Business account owner resolves the pending
      // CRM conversation too. Keep the full history, but clear every older
      // unread customer message in this exact Business dialog. Telegram
      // message_id is monotonic within the private chat, so it is a safer
      // boundary than webhook receipt time when updates arrive out of order.
      if (isOwnerMessage && !update.edited_business_message) {
        const ownerMessageId = Number(msgAny.message_id);
        if (!Number.isFinite(ownerMessageId)) {
          return new Response(JSON.stringify({ ok: false, error: 'business_owner_message_id_missing' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { data: markedRead, error: markReadError } = await supabase
          .rpc('resolve_telegram_conversation_v1', {
            p_user_id: effectiveUserId,
            p_boundary: new Date(Number(msgAny.date || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
            p_transport: 'business',
            p_bot_id: null,
            p_business_account_id: connection.id,
            // The business webhook has Telegram's numeric id here; the
            // database UUID is not required to resolve the original task.
            p_resolution_message_id: null,
            p_boundary_message_id: ownerMessageId,
          });

        if (markReadError) {
          console.error('[BUSINESS] owner reply failed to clear unread messages', markReadError);
          return new Response(JSON.stringify({ ok: false, error: 'business_owner_reply_read_sync_failed' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        console.log('[BUSINESS] owner reply cleared unread messages', {
          user_id: effectiveUserId,
          business_account_id: connection.id,
          owner_message_id: ownerMessageId,
          marked_count: Array.isArray(markedRead) ? Number(markedRead[0]?.marked_count || 0) : 0,
        });
      }

      await supabase
        .from('telegram_business_connections')
        .update({ last_event_at: new Date().toISOString(), last_error: null, updated_at: new Date().toISOString() })
        .eq('id', connection.id);

      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    if (update.deleted_business_messages) {
      const deleted = update.deleted_business_messages;
      const { data: rows } = await supabase
        .from('telegram_messages')
        .select('id, meta')
        .eq('bot_id', botId)
        .eq('business_connection_id', deleted.business_connection_id)
        .eq('telegram_user_id', deleted.chat.id)
        .in('message_id', deleted.message_ids);
      for (const row of rows || []) {
        await supabase.from('telegram_messages').update({
          message_text: null,
          meta: { ...(row.meta || {}), deleted: true, deleted_via: 'telegram_business' },
        }).eq('id', row.id);
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ==========================================
    // Handle chat_join_request - CRITICAL FOR SECURITY
    // ==========================================
    if (update.chat_join_request) {
      const joinRequest = update.chat_join_request;
      const telegramUserId = joinRequest.from.id;
      const chatId = joinRequest.chat.id;
      const chatType = joinRequest.chat.type;

      console.log(`Join request from ${telegramUserId} to chat ${chatId}`);

      const { data: bonusContext, error: bonusError } = await supabase.rpc('resolve_site_questionnaire_bonus_join', {
        p_bot_id: botId, p_channel_id: chatId, p_telegram_user_id: telegramUserId,
      });
      if (bonusError || !bonusContext || typeof bonusContext.configured !== 'boolean') {
        return new Response(JSON.stringify({ ok: false, error: 'bonus_channel_resolution_failed' }), {
          status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const bonusResult = await handleQuestionnaireBonusJoin(bonusContext, chatId, telegramUserId,
        (method, params) => telegramRequest(botToken, method, params));
      if (bonusResult.handled) {
        if (bonusResult.success && !bonusResult.alreadyMember) {
          await logAudit(supabase, {
            user_id: bonusContext.user_id ?? null, telegram_user_id: telegramUserId,
            event_type: bonusResult.approved ? 'QUESTIONNAIRE_BONUS_JOIN_APPROVED' : 'QUESTIONNAIRE_BONUS_JOIN_DECLINED',
            actor_type: 'system', meta: { bot_id: botId, channel_id: chatId, free_permanent: true },
          });
        }
        return new Response(JSON.stringify({ ok: bonusResult.success }), {
          status: bonusResult.success ? 200 : 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Find which club this chat belongs to
      const { data: club } = await supabase
        .from('telegram_clubs')
        .select('id, club_name, join_request_mode')
        .eq('bot_id', botId)
        .or(`chat_id.eq.${chatId},channel_id.eq.${chatId}`)
        .single();

      if (!club) {
        console.log('No club found for chat', chatId);
        // Decline unknown chat requests
        await telegramRequest(botToken, 'declineChatJoinRequest', { chat_id: chatId, user_id: telegramUserId });
        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      // Find user by telegram_user_id
      const { data: profile } = await supabase
        .from('profiles')
        .select('id, user_id')
        .eq('telegram_user_id', telegramUserId)
        .single();

      let approved = false;
      let userId: string | null = profile?.user_id || null;

      if (profile && userId) {
        // Commercial access is canonical. Telegram projection rows may lag
        // behind an already-active subscription or entitlement.
        const access = await hasCommercialAccess(supabase, userId, club.id);
        approved = access.valid;
      }

      if (approved) {
        // Approve join request
        const approveResult = await telegramRequest(botToken, 'approveChatJoinRequest', {
          chat_id: chatId,
          user_id: telegramUserId,
        });

        console.log('Approve result:', approveResult);

        // Update member record
        const isChat = chatType === 'supergroup' || chatType === 'group';
        await supabase.from('telegram_club_members').upsert({
          club_id: club.id,
          telegram_user_id: telegramUserId,
          telegram_username: joinRequest.from.username,
          telegram_first_name: joinRequest.from.first_name,
          telegram_last_name: joinRequest.from.last_name,
          profile_id: profile?.id,
          link_status: profile ? 'linked' : 'not_linked',
          access_status: 'ok',
          in_chat: isChat ? true : undefined,
          in_channel: !isChat ? true : undefined,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'club_id,telegram_user_id' });

        // Log audit
        await logAudit(supabase, {
          club_id: club.id,
          user_id: userId,
          telegram_user_id: telegramUserId,
          event_type: 'JOIN_APPROVED',
          actor_type: 'system',
          telegram_chat_result: approveResult,
          meta: { chat_id: chatId, chat_type: chatType },
        });

        // Send welcome DM
        const welcomeResult = await sendMessage(botToken, telegramUserId, MESSAGES.joinApproved);
        await persistAutomatedOutboundMessage(supabase, {
          sendResult: welcomeResult,
          userId: profile?.user_id || profile?.id || null,
          telegramUserId,
          botId,
          text: MESSAGES.joinApproved,
          source: 'join_request_approved',
        });
      } else {
        // Decline join request
        const declineResult = await telegramRequest(botToken, 'declineChatJoinRequest', {
          chat_id: chatId,
          user_id: telegramUserId,
        });

        console.log('Decline result:', declineResult);

        // Log audit
        await logAudit(supabase, {
          club_id: club.id,
          user_id: userId,
          telegram_user_id: telegramUserId,
          event_type: 'JOIN_DECLINED',
          actor_type: 'system',
          reason: profile ? 'no_active_access' : 'telegram_not_linked',
          telegram_chat_result: declineResult,
          meta: { chat_id: chatId },
        });

        // Send decline DM with subscription link
        const keyboard = {
          inline_keyboard: [[{ text: '💳 Оформить подписку', url: `${getSiteUrl()}/#pricing` }]],
        };
        const declineMessageResult = await sendMessage(botToken, telegramUserId, MESSAGES.joinDeclined, keyboard);
        await persistAutomatedOutboundMessage(supabase, {
          sendResult: declineMessageResult,
          userId: profile?.user_id || profile?.id || null,
          telegramUserId,
          botId,
          text: MESSAGES.joinDeclined,
          source: 'join_request_declined',
          replyMarkup: keyboard,
        });
      }

      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ==========================================
    // Handle /start command
    // ==========================================
    if (update.message?.text?.startsWith('/start')) {
      const msg = update.message;
      const telegramUserId = update.message.from.id;
      const telegramUsername = update.message.from.username;
      const telegramFirstName = update.message.from.first_name;
      const telegramLastName = update.message.from.last_name;
      const chatId = update.message.chat.id;
      const text = update.message.text;
      
      const parts = text.split(' ');
      if (parts.length > 1) {
        const param = parts[1];
        
        // Handle link token
        const { data: tokenData, error: tokenError } = await supabase
          .from('telegram_link_tokens')
          .select('*')
          .eq('token', param)
          .eq('status', 'pending')
          .gt('expires_at', new Date().toISOString())
          .single();

        if (!tokenError && tokenData) {
          // Check if telegram already linked to another profile
          const { data: existingProfile } = await supabase
            .from('profiles')
            .select('id, user_id')
            .eq('telegram_user_id', telegramUserId)
            .maybeSingle();

          if (existingProfile && existingProfile.user_id && existingProfile.user_id !== tokenData.user_id) {
            // Настоящий аккаунт — блокируем.
            await sendMessage(botToken, chatId, MESSAGES.alreadyLinked);
            return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }

          // Гостевой (импортированный) профиль без user_id — освобождаем telegram_user_id,
          // чтобы можно было привязать к настоящему аккаунту.
          if (existingProfile && !existingProfile.user_id) {
            await supabase.from('profiles').update({
              telegram_user_id: null,
              telegram_username: null,
              telegram_linked_at: null,
              telegram_link_status: 'unlinked',
              telegram_last_error: 'released_for_real_account_link',
            }).eq('id', existingProfile.id);

            await supabase.from('telegram_logs').insert({
              user_id: tokenData.user_id,
              action: 'GUEST_TG_RELEASED',
              target: 'profile',
              status: 'ok',
              meta: {
                guest_profile_id: existingProfile.id,
                telegram_user_id: telegramUserId,
              },
            });
          }

          // Link telegram account with new status fields
          await supabase.from('profiles').update({
            telegram_user_id: telegramUserId,
            telegram_username: telegramUsername,
            telegram_linked_at: new Date().toISOString(),
            telegram_link_status: 'active',
            telegram_link_bot_id: tokenData.bot_id || botId,
            telegram_last_check_at: new Date().toISOString(),
            telegram_last_error: null,
          }).eq('user_id', tokenData.user_id);

          // Mark token as confirmed
          await supabase.from('telegram_link_tokens').update({
            used_at: new Date().toISOString(),
            status: 'confirmed',
          }).eq('id', tokenData.id);

          // Log to telegram_logs
          await supabase.from('telegram_logs').insert({
            user_id: tokenData.user_id,
            action: tokenData.action_type === 'relink' ? 'RELINK_SUCCESS' : 'LINK_SUCCESS',
            target: 'profile',
            status: 'ok',
            meta: { telegram_user_id: telegramUserId, telegram_username: telegramUsername },
          });

          // Log to audit
          await supabase.from('telegram_access_audit').insert({
            user_id: tokenData.user_id,
            telegram_user_id: telegramUserId,
            event_type: tokenData.action_type === 'relink' ? 'telegram_relink' : 'telegram_link_confirmed',
            actor_type: 'user',
            meta: { telegram_username: telegramUsername, bot_id: botId },
          });

          await sendMessage(botToken, chatId, MESSAGES.linkSuccess);

          // Auto-fetch and save Telegram profile photo
          try {
            await fetchAndSaveTelegramPhoto(supabase, botToken, telegramUserId, tokenData.user_id);
            console.log('Profile photo fetched for user', tokenData.user_id);
          } catch (photoError) {
            console.error('Failed to fetch profile photo:', photoError);
          }

          // ============================================================
          // CRITICAL: Process PENDING orders that were waiting for Telegram link
          // ============================================================
          console.log('Checking for pending orders after Telegram link...');
          
          const { data: pendingOrders } = await supabase
            .from('orders_v2')
            .select(`
              id, 
              order_number,
              product_id,
              tariff_id,
              offer_id,
              customer_email,
              customer_phone,
              final_price,
              meta,
              products_v2!inner(name, telegram_club_id),
              tariffs!inner(name, code, getcourse_offer_id, access_days)
            `)
            .eq('user_id', tokenData.user_id)
            .eq('status', 'paid')
            .not('meta->gc_sync_pending', 'is', null);

          console.log(`Found ${pendingOrders?.length || 0} pending orders to process`);

          for (const order of pendingOrders || []) {
            try {
              const product = (order as any).products_v2;
              const tariff = (order as any).tariffs;
              const orderMeta = (order.meta as Record<string, any>) || {};
              
              console.log(`Processing pending order ${order.order_number}...`);
              
              // 1. Grant Telegram access if product has club
              if (product?.telegram_club_id) {
                console.log('Granting Telegram access for pending order');
                await supabase.functions.invoke('telegram-grant-access', {
                  body: {
                    user_id: tokenData.user_id,
                    club_id: product?.telegram_club_id || null,
                    source_id: order.id,
                    source: 'telegram_link_pending',
                    duration_days: tariff?.access_days || 30,
                  },
                });
              }
              
              // 2. Sync to GetCourse if configured
              const getcourseOfferId = tariff?.getcourse_offer_id;
              if (getcourseOfferId && order.customer_email) {
                console.log(`Syncing pending order to GetCourse: offer_id=${getcourseOfferId}`);
                
                // Call test-getcourse-sync or send directly
                await supabase.functions.invoke('test-getcourse-sync', {
                  body: { orderId: order.id },
                });
              }
              
              // 3. Mark order as synced (remove pending flags)
              await supabase
                .from('orders_v2')
                .update({
                  meta: {
                    ...orderMeta,
                    gc_sync_pending: null,
                    telegram_access_pending: null,
                    synced_at: new Date().toISOString(),
                    synced_trigger: 'telegram_link',
                  }
                })
                .eq('id', order.id);
              
              console.log(`Order ${order.order_number} synced successfully after Telegram link`);
            } catch (orderErr) {
              console.error(`Error processing pending order ${order.id}:`, orderErr);
            }
          }
          
          // Clear pending notifications about Telegram linking
          await supabase
            .from('pending_telegram_notifications')
            .update({ status: 'sent', sent_at: new Date().toISOString() })
            .eq('user_id', tokenData.user_id)
            .eq('notification_type', 'telegram_link_required')
            .eq('status', 'pending');

          // Check subscription and grant access (v2 first, then legacy) for other subscriptions
          let hasActiveSubscription = false;
          
          // Check subscriptions_v2 first
          const { data: subV2 } = await supabase
            .from('subscriptions_v2')
            .select('id, order_id')
            .eq('user_id', tokenData.user_id)
            .in('status', ['active', 'trial'])
            .gte('access_end_at', new Date().toISOString())
            .limit(1)
            .maybeSingle();

          if (subV2) {
            hasActiveSubscription = true;
            // Resolve club_id from subscription's product
            const { data: subProduct } = await supabase
              .from('subscriptions_v2')
              .select('product_id, products_v2!inner(telegram_club_id)')
              .eq('id', subV2.id)
              .maybeSingle();
            const subClubId = (subProduct?.products_v2 as any)?.telegram_club_id || null;
            
            await supabase.functions.invoke('telegram-grant-access', {
              body: { 
                user_id: tokenData.user_id,
                club_id: subClubId,
                source_id: subV2.order_id,
                source: 'telegram_link',
              },
            });
          } else {
            // Fallback to legacy subscriptions table
            const { data: subscription } = await supabase
              .from('subscriptions')
              .select('*')
              .eq('user_id', tokenData.user_id)
              .eq('is_active', true)
              .gte('expires_at', new Date().toISOString())
              .single();

            if (subscription) {
              hasActiveSubscription = true;
              // Legacy subscriptions path — skip without club_id (legacy data lacks product context)
              console.warn('[TELEGRAM] Legacy subscription path: no club_id resolvable, skipping grant');
              // await supabase.functions.invoke('telegram-grant-access', { body: { user_id: tokenData.user_id } });
            }
          }

          return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // Token expired or invalid
        if (param.length > 10) {
          await sendMessage(botToken, chatId, MESSAGES.linkExpired);
          return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
      }

      // Regular /start - send branded welcome with logo, then check user status
      const { data: profile } = await supabase
        .from('profiles')
        .select('*')
        .eq('telegram_user_id', telegramUserId)
        .single();

      if (!profile) {
        // Brand-new user → create a guest contact so the dialog appears in inbox
        try {
          const tgFirst = (msg.from?.first_name || '').trim() || null;
          const tgLast = (msg.from?.last_name || '').trim() || null;
          const tgUsername = (msg.from?.username || '').trim() || null;
          const fullName = [tgFirst, tgLast].filter(Boolean).join(' ')
            || (tgUsername ? `@${tgUsername}` : `Telegram ${telegramUserId}`);
          const { data: createdGuest, error: guestErr } = await supabase
            .from('profiles')
            .insert({
              user_id: null,
              source: 'telegram_bot',
              telegram_user_id: telegramUserId,
              telegram_username: tgUsername,
              first_name: tgFirst,
              last_name: tgLast,
              full_name: fullName,
              telegram_link_bot_id: botId,
              telegram_link_status: 'guest',
              telegram_linked_at: new Date().toISOString(),
            })
            .select('id')
            .single();
          if (guestErr) {
            console.error('[WEBHOOK] /start guest profile creation failed:', guestErr);
          } else if (createdGuest?.id) {
            // Save the /start message so the dialog has content in inbox
            await supabase.from('telegram_messages').insert({
              user_id: createdGuest.id,
              telegram_user_id: telegramUserId,
              bot_id: botId,
              direction: 'incoming',
              message_text: '/start',
              message_id: msg.message_id,
              status: 'sent',
              meta: { webhook_stage: 'inserted', raw: msg, is_guest_start: true, telegram_update_id: update.update_id },
            });
            console.log('[WEBHOOK] Created guest via /start', createdGuest.id, 'tg', telegramUserId);
          }
        } catch (e) {
          console.error('[WEBHOOK] /start guest creation exception:', e);
        }

        // New user - send logo + welcome + link buttons
        const keyboard = {
          inline_keyboard: [
            [{ text: '🔗 Привязать Telegram', url: `${getSiteUrl()}/dashboard` }],
            [{ text: '💳 Оформить подписку', url: `${getSiteUrl()}/#pricing` }],
          ],
        };
        // Send welcome with logo
        await sendPhotoWithCaption(botToken, chatId, CLUB_LOGO_URL, MESSAGES.welcome, keyboard);
      } else {
        const { data: subscription } = await supabase
          .from('subscriptions')
          .select('*')
          .eq('user_id', profile.user_id)
          .eq('is_active', true)
          .single();

        if (subscription?.expires_at && new Date(subscription.expires_at) > new Date()) {
          // Active subscription - send logo + access granted
          await sendPhotoWithCaption(botToken, chatId, CLUB_LOGO_URL, MESSAGES.accessGranted);
        } else {
          // No subscription - send logo + no subscription message
          const keyboard = {
            inline_keyboard: [[{ text: '💳 Оформить подписку', url: `${getSiteUrl()}/#pricing` }]],
          };
          await sendPhotoWithCaption(botToken, chatId, CLUB_LOGO_URL, MESSAGES.noSubscription, keyboard);
        }
      }
    }


    // ==========================================
    // Handle regular messages - save for analytics
    // ==========================================
    if (update.message && !update.message.text?.startsWith('/')) {
      const msg = update.message;
      const chatId = msg.chat.id;
      const chatType = msg.chat.type;

      // Save private messages to telegram_messages for admin chat history
      if (chatType === 'private') {
        const telegramUserId = msg.from.id;

        // Find profile by telegram_user_id (may be a real user or a guest)
        const { data: existingProfile } = await supabase
          .from('profiles')
          .select('id, user_id, first_name, last_name, full_name, telegram_username')
          .eq('telegram_user_id', telegramUserId)
          .maybeSingle();

        let profile: any = existingProfile;
        let isGuestProfile = !profile?.user_id && !!profile;
        let justCreatedGuest = false;

        // No profile at all → create a "guest" contact so the message lands in inbox
        if (!profile) {
          const tgFirst = (msg.from?.first_name || '').trim() || null;
          const tgLast = (msg.from?.last_name || '').trim() || null;
          const tgUsername = (msg.from?.username || '').trim() || null;
          const fullName = [tgFirst, tgLast].filter(Boolean).join(' ')
            || (tgUsername ? `@${tgUsername}` : `Telegram ${telegramUserId}`);
          const { data: createdGuest, error: guestErr } = await supabase
            .from('profiles')
            .insert({
              user_id: null,
              source: 'telegram_bot',
              telegram_user_id: telegramUserId,
              telegram_username: tgUsername,
              first_name: tgFirst,
              last_name: tgLast,
              full_name: fullName,
              telegram_link_bot_id: botId,
              telegram_link_status: 'guest',
              telegram_linked_at: new Date().toISOString(),
            })
            .select('id, user_id, first_name, last_name, full_name, telegram_username')
            .single();
          if (guestErr) {
            console.error('[WEBHOOK] Guest profile creation failed:', guestErr);
          } else {
            profile = createdGuest;
            isGuestProfile = true;
            justCreatedGuest = true;
            console.log('[WEBHOOK] Created guest profile', profile?.id, 'for tg', telegramUserId);
          }
        }

        // Effective key used for dialog grouping in telegram_messages.user_id
        // (this column has no FK to auth.users; for guests we use profile.id).
        const effectiveUserId: string | null = profile?.user_id || profile?.id || null;

        if (!effectiveUserId) {
          return new Response(JSON.stringify({ ok: false, error: 'contact_persistence_failed' }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        if (effectiveUserId) {
          // Determine file info if present
          let fileType: string | null = null;
          let fileName: string | null = null;
          let fileId: string | null = null;
          let fileUrl: string | null = null;
          const msgAny = msg as any;
          
          if (msgAny.photo && msgAny.photo.length > 0) {
            fileType = 'photo';
            fileName = 'photo.jpg';
            // Get the largest photo (last in array)
            fileId = msgAny.photo[msgAny.photo.length - 1].file_id;
          } else if (msgAny.video) {
            fileType = 'video';
            fileName = msgAny.video?.file_name || 'video.mp4';
            fileId = msgAny.video.file_id;
          } else if (msgAny.video_note) {
            fileType = 'video_note';
            fileName = 'video_note.mp4';
            fileId = msgAny.video_note.file_id;
          } else if (msgAny.audio) {
            fileType = 'audio';
            fileName = msgAny.audio?.file_name || 'audio.mp3';
            fileId = msgAny.audio.file_id;
          } else if (msgAny.voice) {
            fileType = 'voice';
            fileName = 'voice.ogg';
            fileId = msgAny.voice.file_id;
          } else if (msgAny.document) {
            fileType = 'document';
            fileName = msgAny.document?.file_name || 'file';
            fileId = msgAny.document.file_id;
          } else if (msgAny.sticker) {
            fileType = 'sticker';
            fileName = msgAny.sticker?.emoji || 'sticker';
            fileId = msgAny.sticker.file_id;
          }
          
          // ========== TWO-PHASE FAIL-OPEN PATTERN ==========
          // Phase 1: INSERT immediately with pending status
          // Phase 2: Upload file, then UPDATE meta
          
          const webhookStartTime = Date.now();
          let webhookStage = 'parsed';
          let webhookError: string | null = null;
          
          // Initialize all variables at top scope
          let storageBucket: string | null = null;
          let storagePath: string | null = null;
          let contentType: string | null = null;
          let uploadedFileSize: number | null = null;
          let dbMessageId: string | null = null;
          
          // Safe filename sanitizer with try/catch
          const safeSanitizeFileName = (name: string, defaultExt?: string): string => {
            try {
              if (!name) return 'file' + (defaultExt || '');
              const lastDot = name.lastIndexOf('.');
              const ext = lastDot > 0 ? name.slice(lastDot).toLowerCase() : (defaultExt || '');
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
              
              safe = safe.replace(/\s+/g, '_').replace(/[^a-z0-9_.-]/g, '').replace(/_+/g, '_').slice(0, 100);
              return (safe || 'file') + ext;
            } catch {
              return 'file' + (defaultExt || '');
            }
          };

          // PHASE 1: IMMEDIATE INSERT with pending status
          const baseMeta = {
            file_type: fileType || null,
            file_name: fileName || null,
            file_id: fileId || null,
            mime_type: null,
            file_size: null,
            storage_bucket: null,
            storage_path: null,
            upload_status: fileId ? 'pending' : null,
            webhook_stage: 'inserted',
            raw: msg,
            telegram_update_id: update.update_id,
          };
          
          try {
            webhookStage = 'inserting';
            const { data: insertedMsg, error: insertError } = await supabase
              .from('telegram_messages')
              .insert({
                user_id: effectiveUserId,
                telegram_user_id: telegramUserId,
                bot_id: botId,
                direction: 'incoming',
                message_text: msg.text || msg.caption || null,
                message_id: msg.message_id,
                reply_to_message_id: msg.reply_to_message?.message_id || null,
                status: 'sent',
                meta: baseMeta
              })
              .select('id')
              .single();
            
            if (insertError?.code === '23505' && insertError.message?.includes('telegram_messages_bot_update_dedupe_idx')) {
              // This update was persisted already. Do not repeat ticket bridges,
              // notifications, or AI replies when Telegram retries delivery.
              return new Response(JSON.stringify({ ok: true, duplicate: true }), {
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }
            if (insertError) {
              console.error('[WEBHOOK] Phase 1 insert failed:', insertError);
              webhookError = String(insertError.message || insertError);
            } else {
              dbMessageId = insertedMsg?.id || null;
              webhookStage = 'inserted';
              console.log(`[WEBHOOK] Phase 1: Inserted message ${msg.message_id} as ${dbMessageId}`);
            }
          } catch (insertErr) {
            console.error('[WEBHOOK] Phase 1 exception:', insertErr);
            webhookError = String(insertErr);
          }

          if (!dbMessageId && !__AUDIT_SHAPE_ACTIVE) {
            await supabase.from('audit_logs').insert({
              actor_type: 'system', actor_user_id: null, actor_label: 'telegram-webhook',
              action: 'webhook_message_received',
              meta: { bot_id: botId, update_id: update.update_id,
                message_id: msg.message_id, db_message_id: null,
                stage: 'insert_failed', error: 'message_persistence_failed' },
            });
            return new Response(JSON.stringify({ ok: false, error: 'message_persistence_failed' }), {
              status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }

          // One-time confirmation to a brand-new guest so they know the team will reply
          if (justCreatedGuest && botToken) {
            try {
              const botDisplayName = (bot?.bot_name || '').trim() || 'команды';
              await sendMessage(
                botToken,
                chatId,
                `Спасибо! Ваше сообщение получено, ${botDisplayName === 'команды' ? 'команда' : 'команда ' + botDisplayName} ответит в ближайшее время.`
              );
            } catch (ackErr) {
              console.error('[WEBHOOK] Guest ack send failed:', ackErr);
            }
          }


          // ========== HOTFIX: EARLY RETURN ==========
          // Return IMMEDIATELY to Telegram after Phase 1 INSERT
          // File processing will be done by async worker (media_jobs queue)
          // This prevents Telegram webhook timeouts
          
          const webhookMs = Date.now() - webhookStartTime;
          console.log(`[WEBHOOK] Early ACK for message ${msg.message_id}, dbId: ${dbMessageId}, file pending: ${!!fileId}, ms: ${webhookMs}`);
          
          // Queue media job if file present (BEFORE return)
          if (fileId && dbMessageId && botId) {
            try {
              await supabase.from("media_jobs").insert({
                message_db_id: dbMessageId,
                user_id: effectiveUserId,
                bot_id: botId,
                telegram_file_id: fileId,
                file_type: fileType,
                file_name: fileName,
              });

              // Update meta.upload_status='pending' (merge with existing)
              const prev = baseMeta || {};
              await supabase.from("telegram_messages")
                .update({ meta: { ...prev, upload_status: "pending", webhook_stage: "queued" } })
                .eq("id", dbMessageId);
                
              console.log(`[WEBHOOK] Media job queued for ${dbMessageId}`);

              // FAST-MEDIA: fire-and-forget invoke of media worker, чтобы не ждать
              // следующего тика cron (1 минута). Worker идемпотентен через media_jobs.
              // ВАЖНО: worker требует X-Worker-Token (не service key).
              try {
                const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
                const workerToken = Deno.env.get('TELEGRAM_MEDIA_WORKER_TOKEN') || '';
                if (!workerToken) {
                  console.warn('[WEBHOOK] TELEGRAM_MEDIA_WORKER_TOKEN missing — fast-media skip, cron will pick up');
                } else {
                  const workerPromise = fetch(`${supabaseUrl}/functions/v1/telegram-media-worker`, {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'x-worker-token': workerToken,
                    },
                    body: JSON.stringify({
                      trigger: 'webhook',
                      message_db_id: dbMessageId,
                      user_id: effectiveUserId,
                      limit: 5,
                    }),
                  }).catch((e) => console.error('[WEBHOOK] media-worker invoke failed:', e));
                  // @ts-ignore — Deno EdgeRuntime API
                  if (typeof EdgeRuntime !== 'undefined' && (EdgeRuntime as any).waitUntil) {
                    // @ts-ignore
                    (EdgeRuntime as any).waitUntil(workerPromise);
                  }
                }
              } catch (invokeErr) {
                console.error('[WEBHOOK] media-worker invoke error:', invokeErr);
              }
            } catch (qErr) {
              console.error("[WEBHOOK] queue media_jobs failed:", qErr);
            }
          }

          // ========== SUPPORT TICKET BRIDGE (TG → Ticket) ==========
          // If user has an active bridged ticket, create a ticket_message.
          // Guests (no auth user) cannot author ticket messages — skip the bridge.
          if (!isGuestProfile) {
          try {
            const { data: bridgedTicket } = await supabase
              .from('support_tickets')
              .select('id')
              .eq('telegram_bridge_enabled', true)
              .eq('telegram_user_id', telegramUserId)
              .not('status', 'in', '("closed","resolved")')
              .order('updated_at', { ascending: false })
              .limit(1)
              .maybeSingle();

            if (bridgedTicket) {
              // Check if this is a feedback ticket — skip inbound for feedback
              const { data: feedbackCtx } = await supabase
                .from('ticket_training_context')
                .select('id')
                .eq('ticket_id', bridgedTicket.id)
                .limit(1)
                .maybeSingle();

              if (feedbackCtx) {
                console.log('[BRIDGE] skip inbound for feedback ticket:', bridgedTicket.id);
              } else {
              const msgText = msg.text || msg.caption || '[медиа]';
              
              // Get profile full_name for author_name
              const { data: authorProfile } = await supabase
                .from('profiles')
                .select('full_name')
                .eq('user_id', profile.user_id)
                .single();

              const { data: insertedTicketMsg } = await supabase
                .from('ticket_messages')
                .insert({
                  ticket_id: bridgedTicket.id,
                  author_id: profile.user_id,
                  author_type: 'user',
                  author_name: authorProfile?.full_name || null,
                  message: msgText,
                  is_internal: false,
                  attachments: [],
                })
                .select('id')
                .single();

              if (insertedTicketMsg) {
                // Record sync
                await supabase.from('ticket_telegram_sync').insert({
                  ticket_id: bridgedTicket.id,
                  ticket_message_id: insertedTicketMsg.id,
                  telegram_message_id: msg.message_id,
                  direction: 'from_telegram',
                });

                // Mark ticket as having unread for admin
                await supabase
                  .from('support_tickets')
                  .update({ has_unread_admin: true, updated_at: new Date().toISOString() })
                  .eq('id', bridgedTicket.id);
              }

              console.log(`[BRIDGE] TG message ${msg.message_id} → ticket ${bridgedTicket.id}`);
              } // end else (not feedback)
            }
          } catch (bridgeErr) {
            console.error('[BRIDGE] Error:', bridgeErr);
          }
          } // end if (!isGuestProfile) bridge guard



          // ========== AI SUPPORT INTEGRATION ==========
          // Invoke AI support for text messages (non-blocking) — only for real users
          if (msg.text && !fileId && !isGuestProfile) {
            invokeAISupport(supabase, {
              telegramUserId,
              messageText: msg.text,
              botId,
              messageId: msg.message_id,
              botToken,
              chatId,
              profileUserId: profile.user_id,
            }).catch(err => console.error('[AI Support] Invocation error:', err));
          }


          // ========== PUSH NOTIFICATIONS TO ADMINS ==========
          // Send browser push to all admins with support.view permission
          try {
            const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
            const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
            
            // Get admin user IDs (super_admin role or support.view permission)
            const { data: adminRoles } = await supabase
              .from('user_roles_v2')
              .select('user_id, roles!inner(code)')
              .in('roles.code', ['super_admin', 'admin']);
            
            const adminUserIds = [...new Set((adminRoles || []).map((r: any) => r.user_id))];
            
            if (adminUserIds.length > 0) {
              // ============================================================
              // Resolve sender display name from PLATFORM profile (SOT).
              // Mirrors src/lib/nameUtils.ts → formatContactName used in
              // Контакт-центр UI ("Шостак Каролина", "Дергелёва Ольга").
              // Pure helper — no DB writes, no side effects.
              // ============================================================
              // Reuse the profile we already loaded/created (works for guests too).
              const platformProfile: { first_name: string | null; last_name: string | null; full_name: string | null } | null =
                profile
                  ? {
                      first_name: profile.first_name ?? null,
                      last_name: profile.last_name ?? null,
                      full_name: profile.full_name ?? null,
                    }
                  : null;


              const resolvePlatformDisplayName = (
                pp: { first_name: string | null; last_name: string | null; full_name: string | null } | null,
                tgFrom: { first_name?: string; last_name?: string; username?: string } | undefined,
              ): { senderName: string; source: string; fallback: boolean } => {
                const first = pp?.first_name?.trim() || null;
                const last = pp?.last_name?.trim() || null;
                const full = pp?.full_name?.trim() || null;
                if (last && first) return { senderName: `${last} ${first}`, source: 'platform_first_last', fallback: false };
                if (last) return { senderName: last, source: 'platform_last', fallback: false };
                if (first) return { senderName: first, source: 'platform_first', fallback: false };
                if (full) return { senderName: full, source: 'platform_full', fallback: false };
                // Fallback (вариант 1): TG first+last → @username → generic
                const tgFirst = tgFrom?.first_name?.trim() || '';
                const tgLast = tgFrom?.last_name?.trim() || '';
                const tgFull = [tgFirst, tgLast].filter(Boolean).join(' ');
                if (tgFull) return { senderName: tgFull, source: 'tg_first_last', fallback: true };
                if (tgFrom?.username) return { senderName: `@${tgFrom.username}`, source: 'tg_username', fallback: true };
                return { senderName: 'Сообщение из Telegram', source: 'generic', fallback: true };
              };

              const { senderName, source, fallback } = resolvePlatformDisplayName(platformProfile, msg.from);
              const msgPreview = (msg.text || msg.caption || '[медиа]').slice(0, 100);

              // PII-safe log: only source / IDs / fallback flag — no names, no message text.
              console.log('[Push][telegram] resolved name', JSON.stringify({
                source,
                profile_user_id: profile?.user_id ?? null,
                profile_id: profile?.id ?? null,
                is_guest: isGuestProfile,
                tg_id: telegramUserId,
                fallback,
              }));

              const pushResponse = await fetch(`${supabaseUrl}/functions/v1/send-push-notification`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${supabaseServiceKey}`,
                },
                body: JSON.stringify({
                  user_ids: adminUserIds,
                  title: `💬 ${senderName}`,
                  body: msgPreview,
                  url: '/admin/communication',
                  tag: `tg-msg-${telegramUserId}`,
                }),
              });
              if (!pushResponse.ok) {
                console.error(
                  '[Push] Send failed:',
                  pushResponse.status,
                  await pushResponse.text(),
                );
              }
            }
          } catch (pushErr) {
            console.error('[Push] Admin notification error:', pushErr);
          }

          // Await the audit write before returning; message persistence is already durable.
          await Promise.resolve(
            supabase.from('audit_logs').insert({
              actor_type: 'system',
              actor_user_id: null,
              actor_label: 'telegram-webhook',
              action: 'webhook_message_received',
              meta: {
                bot_id: botId,
                update_id: update.update_id,
                message_id: msg.message_id,
                db_message_id: dbMessageId,
                telegram_user_id: telegramUserId,
                stage: webhookStage,
                ms: webhookMs,
                has_file: !!fileId,
                file_type: fileType,
                upload_status: fileId ? 'pending' : null,
                error: webhookError
              }
            })
          ).then(() => {
            console.log('[WEBHOOK] Audit log written');
          }).catch((err: unknown) => {
            console.error('[WEBHOOK] Audit log failed:', err);
          });
          
          // IMMEDIATE RETURN - don't block on file processing
          return new Response(JSON.stringify({ ok: true, fast_ack: true }), { 
            headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
          });
          
          // ========== PHASE 2: DISABLED ==========
          // File upload moved to async worker (telegram-media-worker)
          // This entire block is now unreachable - kept for reference only
          /*
          if (fileId && botToken && dbMessageId) {
            // ... file upload code disabled ...
          }
          */
        }
      }

    }

    // ==========================================
    // Handle chat_member (user joined/left chat) — PATCH P0.9.8
    // ==========================================
    if (update.chat_member) {
      const cm = update.chat_member;
      const telegramUserId = cm.new_chat_member.user.id;
      const chatId = cm.chat.id;
      const chatType = cm.chat.type;
      const newStatus = cm.new_chat_member.status;
      const oldStatus = cm.old_chat_member.status;

      console.log(`[chat_member] User ${telegramUserId} in ${chatType} ${chatId}: ${oldStatus} -> ${newStatus}`);

      // Find club by chat_id or channel_id
      const { data: club } = await supabase
        .from('telegram_clubs')
        .select('id')
        .eq('bot_id', botId)
        .or(`chat_id.eq.${chatId},channel_id.eq.${chatId}`)
        .maybeSingle();

      if (club) {
        // Determine if this is chat or channel
        const isChat = chatType === 'supergroup' || chatType === 'group';
        const isJoin = ['member', 'administrator', 'creator'].includes(newStatus) && ['left', 'kicked', 'restricted'].includes(oldStatus);
        const isLeave = ['left', 'kicked'].includes(newStatus) && ['member', 'administrator', 'creator'].includes(oldStatus);

        if (isJoin) {
          // User JOINED
          const updateFields: Record<string, unknown> = {
            updated_at: new Date().toISOString(),
            last_verified_at: new Date().toISOString(),
          };
          if (isChat) {
            updateFields.in_chat = true;
            updateFields.verified_in_chat_at = new Date().toISOString();
          } else {
            updateFields.in_channel = true;
            updateFields.verified_in_channel_at = new Date().toISOString();
          }

          await supabase.from('telegram_club_members')
            .update(updateFields)
            .eq('club_id', club.id)
            .eq('telegram_user_id', telegramUserId);

          // Try to match invite link
          if (cm.invite_link?.invite_link) {
            const inviteUrl = cm.invite_link.invite_link;
            const plusMatch = inviteUrl.match(/\+([A-Za-z0-9_-]+)$/);
            const joinMatch = inviteUrl.match(/joinchat\/([A-Za-z0-9_-]+)$/);
            const inviteCode = plusMatch?.[1] || joinMatch?.[1] || null;

            if (inviteCode) {
              // v5.3: select all matching codes (any status) to detect cross-club + reuse
              const { data: anyByCode } = await supabase
                .from('telegram_invite_links')
                .select('id, telegram_user_id, profile_id, club_id, status, target_chat_id, expires_at')
                .eq('invite_code', inviteCode)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();

              if (anyByCode) {
                const baseMeta = {
                  club_id: club.id,
                  tg_id: telegramUserId,
                  expected_tg_id: anyByCode.telegram_user_id,
                  invite_link_id: anyByCode.id,
                  invite_code: inviteCode,
                  source_function: 'telegram-webhook',
                };

                // CROSS-CLUB guard: invite belongs to a different club
                if (anyByCode.club_id && anyByCode.club_id !== club.id) {
                  await logAudit(supabase, {
                    club_id: club.id,
                    telegram_user_id: telegramUserId,
                    event_type: 'INVITE_BLOCKED_CROSS_CLUB',
                    actor_type: 'system',
                    reason: 'invite_club_mismatch',
                    meta: { ...baseMeta, invite_club_id: anyByCode.club_id, decision: 'blocked' },
                  });
                } else if (anyByCode.status && !['created', 'sent'].includes(anyByCode.status)) {
                  // EXPIRED or REUSED — link not in active state
                  await logAudit(supabase, {
                    club_id: club.id,
                    telegram_user_id: telegramUserId,
                    event_type: 'INVITE_EXPIRED_OR_REUSED',
                    actor_type: 'system',
                    reason: `invite_status_${anyByCode.status}`,
                    meta: { ...baseMeta, prev_status: anyByCode.status, decision: 'blocked' },
                  });
                } else if (anyByCode.telegram_user_id && anyByCode.telegram_user_id !== telegramUserId) {
                  // MISMATCH: wrong tg_id used the personal link
                  await supabase.from('telegram_invite_links')
                    .update({ status: 'mismatch', used_at: new Date().toISOString(), used_by_telegram_user_id: telegramUserId })
                    .eq('id', anyByCode.id);

                  await logAudit(supabase, {
                    club_id: club.id,
                    telegram_user_id: telegramUserId,
                    event_type: 'INVITE_MISMATCH',
                    actor_type: 'system',
                    reason: 'expected_tg_id_mismatch',
                    meta: { ...baseMeta, actual_tg_id: telegramUserId, decision: 'mismatch' },
                  });
                } else {
                  // Successful match → INVITE_USED
                  await supabase.from('telegram_invite_links')
                    .update({ status: 'used', used_at: new Date().toISOString(), used_by_telegram_user_id: telegramUserId })
                    .eq('id', anyByCode.id);

                  await logAudit(supabase, {
                    club_id: club.id,
                    telegram_user_id: telegramUserId,
                    event_type: 'INVITE_USED',
                    actor_type: 'system',
                    reason: 'expected_tg_id_match',
                    meta: { ...baseMeta, decision: 'used' },
                  });
                }
              }
            }
          } else {
            // No invite_link in update — check profile mapping for weak mismatch
            const { data: memberRecord } = await supabase
              .from('telegram_club_members')
              .select('profile_id')
              .eq('club_id', club.id)
              .eq('telegram_user_id', telegramUserId)
              .maybeSingle();

            // If we have a profile linked to a different TG user, log weak mismatch
            if (memberRecord?.profile_id) {
              const { data: profile } = await supabase
                .from('profiles')
                .select('telegram_user_id')
                .eq('id', memberRecord.profile_id)
                .maybeSingle();

              if (profile?.telegram_user_id && Number(profile.telegram_user_id) !== telegramUserId) {
                await logAudit(supabase, {
                  club_id: club.id,
                  telegram_user_id: telegramUserId,
                  event_type: 'INVITE_MISMATCH_WEAK',
                  actor_type: 'system',
                  meta: { expected_tg_id: profile.telegram_user_id, actual_tg_id: telegramUserId },
                });
              }
            }
          }

          await logAudit(supabase, {
            club_id: club.id,
            telegram_user_id: telegramUserId,
            event_type: 'JOIN_VERIFIED',
            actor_type: 'system',
            meta: { chat_id: chatId, chat_type: chatType, has_invite_link: !!cm.invite_link },
          });
        }

        if (isLeave) {
          // User LEFT or was KICKED
          const updateFields: Record<string, unknown> = {
            updated_at: new Date().toISOString(),
          };
          if (isChat) {
            updateFields.in_chat = false;
            updateFields.verified_in_chat_at = null;
          } else {
            updateFields.in_channel = false;
            updateFields.verified_in_channel_at = null;
          }

          await supabase.from('telegram_club_members')
            .update(updateFields)
            .eq('club_id', club.id)
            .eq('telegram_user_id', telegramUserId);

          await logAudit(supabase, {
            club_id: club.id,
            telegram_user_id: telegramUserId,
            event_type: newStatus === 'kicked' ? 'MEMBER_KICKED' : 'MEMBER_LEFT',
            actor_type: 'system',
            meta: { chat_id: chatId, chat_type: chatType },
          });
        }
      }

      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ==========================================
    // Handle message_reaction (user reacted to a message)
    // ==========================================
    if (update.message_reaction) {
      const reaction = update.message_reaction;
      const chatId = reaction.chat.id;
      const telegramMessageId = reaction.message_id;
      const telegramUserId = reaction.user?.id || reaction.actor_chat?.id;

      if (telegramUserId && reaction.chat.type === 'private') {
        try {
          // Provider message IDs are scoped to this bot's private chat. Never
          // attach a bot reaction to another bot or a Business transport row.
          const { data: dbMsg, error: messageError } = await supabase
            .from('telegram_messages')
            .select('id, user_id')
            .eq('message_id', telegramMessageId)
            .eq('telegram_user_id', chatId)
            .eq('bot_id', botId)
            .eq('transport', 'bot')
            .is('business_account_id', null)
            .is('business_connection_id', null)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (messageError) throw new Error('reaction_message_lookup_failed');

          if (dbMsg) {
            // Determine added and removed emojis
            const oldEmojis = (reaction.old_reaction || [])
              .filter(r => r.type === 'emoji' && r.emoji)
              .map(r => r.emoji!);
            const newEmojis = (reaction.new_reaction || [])
              .filter(r => r.type === 'emoji' && r.emoji)
              .map(r => r.emoji!);

            const added = newEmojis.filter(e => !oldEmojis.includes(e));
            const removed = oldEmojis.filter(e => !newEmojis.includes(e));

            // Find profile user_id for the actual reactor (not message author)
            const { data: reactorProfile, error: reactorError } = await supabase
              .from('profiles')
              .select('user_id')
              .eq('telegram_user_id', telegramUserId)
              .maybeSingle();
            if (reactorError) throw new Error('reaction_actor_lookup_failed');

            if (!reactorProfile) {
              console.log(`[REACTION] unmapped_reactor: tg_user=${telegramUserId}, skipping`);
              return new Response(JSON.stringify({ ok: true }), {
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }

            const reactorUserId = reactorProfile.user_id;

            // Remove reactions
            for (const emoji of removed) {
              const { error } = await supabase
                .from('telegram_message_reactions')
                .delete()
                .eq('message_id', dbMsg.id)
                .eq('user_id', reactorUserId)
                .eq('emoji', emoji);
              if (error) throw new Error('reaction_delete_failed');
            }

            // Add reactions (upsert-safe via unique constraint)
            for (const emoji of added) {
              const { error } = await supabase
                .from('telegram_message_reactions')
                .upsert(
                  {
                    message_id: dbMsg.id,
                    user_id: reactorUserId,
                    emoji,
                  },
                  { onConflict: 'message_id,user_id,emoji' }
                );
              if (error) throw new Error('reaction_upsert_failed');
            }

            console.log(`[REACTION] tg_user=${telegramUserId} msg=${telegramMessageId} added=${added.join(',')} removed=${removed.join(',')}`);
          } else {
            console.log(`[REACTION] No DB message found for tg_msg_id=${telegramMessageId} tg_user=${telegramUserId}`);
          }
        } catch (reactionErr) {
          console.error('[REACTION] Error processing message_reaction:', reactionErr);
          return new Response(JSON.stringify({ ok: false, error: 'reaction_processing_failed' }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ==========================================
    // Handle my_chat_member (bot added to chat)
    // ==========================================
    if (update.my_chat_member) {
      const chatMember = update.my_chat_member;
      const chatType = chatMember.chat.type;
      const chatIdValue = chatMember.chat.id;
      const newStatus = chatMember.new_chat_member.status;

      console.log(`Bot status changed in ${chatType} ${chatIdValue}: ${newStatus}`);

      if (newStatus === 'administrator') {
        if (chatType === 'supergroup' || chatType === 'group') {
          await supabase.from('telegram_clubs').update({
            chat_id: chatIdValue,
            chat_status: 'active',
          }).eq('bot_id', botId).is('chat_id', null);
        } else if (chatType === 'channel') {
          const { data: bonusRoute, error: bonusRouteError } = await supabase.rpc('resolve_site_questionnaire_bonus_join', {
            p_bot_id: botId, p_channel_id: chatIdValue,
          });
          if (bonusRouteError || !bonusRoute || typeof bonusRoute.configured !== 'boolean') {
            return new Response(JSON.stringify({ ok: false, error: 'bonus_channel_resolution_failed' }), {
              status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          if (bonusRoute.configured) {
            return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          await supabase.from('telegram_clubs').update({
            channel_id: chatIdValue,
            channel_status: 'active',
          }).eq('bot_id', botId).is('channel_id', null);
        }
      }
    }

    return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  } catch (error) {
    console.error('Webhook error:', error);
    return new Response(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'Unknown' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
})(req);
});
