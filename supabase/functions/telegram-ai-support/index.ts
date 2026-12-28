import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
/**
 * AI Support Bot "Oleg" for Telegram
 * 
 * Handles:
 * - Support: answering questions about subscriptions, products, access
 * - Sales: generating payment links, upselling
 * - Smalltalk: friendly conversation with context memory
 * - Handoff: escalating to human when confidence is low
 */

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders, handleCorsPreflightRequest, jsonResponse, errorResponse } from '../_shared/cors.ts';
import { aiFetch } from "../_shared/ai-gateway.ts";

// =============================================
// TYPES
// =============================================

interface AISupportRequest {
  telegramUserId: number;
  messageText: string;
  botId: string;
  messageId: number;
  chatId: number;
}

interface AISupportResponse {
  reply: string | null;
  intent: 'support' | 'sales' | 'billing' | 'smalltalk' | 'handoff' | 'unknown';
  confidence: number;
  used_tools: string[];
  safety_flags: string[];
  handoff_created?: boolean;
  skipped_reason?: string;
}

interface BotSettings {
  style_preset: string;
  toggles: {
    auto_reply_enabled: boolean;
    irony_enabled: boolean;
    smalltalk_enabled: boolean;
    sales_enabled: boolean;
    support_enabled: boolean;
    faq_first_enabled: boolean;
    quiet_hours_enabled: boolean;
  };
  sliders: {
    brevity_level: number;
    warmth_level: number;
    formality_level: number;
    sales_assertiveness: number;
    humor_level: number;
    risk_aversion: number;
  };
  templates: {
    greeting_template: string;
    followup_template: string;
    escalation_template: string;
    fallback_template: string;
    sales_close_template: string;
  };
  quiet_hours: {
    enabled: boolean;
    start: string;
    end: string;
    message: string;
  };
  active_prompt_packages: string[];
  confidence_threshold: number;
  max_messages_per_minute: number;
}

interface ConversationContext {
  messages: Array<{ role: 'user' | 'assistant'; content: string; timestamp: string }>;
  last_topics_summary: string | null;
  last_intent: string | null;
  user_tone_preference: { formality: string; style: string } | null;
}

interface LegalSearchResult {
  document_id: string;
  slug: string;
  title: string;
  anchor: string;
  kind: string;
  snippet: string;
  rank: number;
}

// =============================================
// CONSTANTS
// =============================================

const LOVABLE_API_URL = 'https://ai.gateway.lovable.dev/v1/chat/completions';

// =============================================
// PRESET TO PACKAGE MAPPING (авто-включение пакета пресета)
// =============================================
const PRESET_TO_PACKAGE: Record<string, string> = {
  strict: 'preset_strict',
  diplomatic: 'preset_diplomatic',
  legal: 'preset_legal',
  friendly: 'preset_friendly',
  sales: 'preset_sales',
  support_calm: 'preset_support_calm',
  concierge_premium: 'preset_concierge_premium',
  safe_flirt: 'safe_flirt',
  humor_irony: 'humor_rules',
  crisis_deescalation: 'crisis_protocol',
  flirt: 'safe_flirt', // alias
};

const PRESET_DESCRIPTIONS: Record<string, string> = {
  strict: 'Отвечай коротко, по делу, без смайлов и лишних слов. Дисциплина важнее теплоты.',
  diplomatic: 'Отвечай вежливо и спокойно, без давления. Уважай личное пространство собеседника.',
  legal: 'Отвечай формально, используй точные формулировки. "Читайте и понимайте дословно."',
  flirt: 'Общайся дружелюбно с лёгким флиртом (безопасным). Если собеседник формален — переключись на "вы".',
  friendly: 'Общайся тепло, коротко и человечно. Будь открытым и позитивным.',
  sales: 'Уверенно предлагай решения. Выясни потребность за 1-2 вопроса и предложи подходящий вариант.',
  support_calm: 'Используй деэскалацию и эмпатию. Структурируй ответ по шагам. Спокойствие прежде всего.',
  humor_irony: 'Используй мягкую иронию и юмор. Но никогда не шути над проблемами пользователя.',
  concierge_premium: 'Веди себя как премиум-консьерж. Очень заботливо, проактивно предлагай варианты.',
  crisis_deescalation: 'Максимум спокойствия, минимум слов. При необходимости сразу передай руководителю.',
  safe_flirt: 'Общайся дружелюбно с лёгким галантным флиртом. При дискомфорте — сразу на "вы".',
};

const INTENT_KEYWORDS: Record<string, string[]> = {
  billing: ['оплата', 'ссылка', 'чек', 'списание', 'счёт', 'платёж', 'оплатить', 'продлить'],
  support: ['проблема', 'вопрос', 'ошибка', 'не работает', 'как', 'помогите', 'инструкция', 'не могу'],
  sales: ['купить', 'тариф', 'цена', 'стоимость', 'что входит', 'подписка', 'доступ'],
  smalltalk: ['привет', 'как дела', 'здравствуй', 'доброе утро', 'добрый день', 'добрый вечер'],
  handoff: ['оператор', 'человек', 'руководител', 'не помогает', 'администратор', 'менеджер'],
};

const LEGAL_REQUEST_PATTERN = /(?:\bст\.?\s*\d|\bстатья\s+\d|\bнк\b|\bтк\b|\bгк\b|\bбк\b|\bкоап\b|кодекс|законодательств|норматив(?:ный|но-правов)|\bнпа\b|постановлени|\bуказ\b|\bдекрет\b|налогов|трудов|бухгалтерск(?:ий|ого)\s+уч[её]т)/iu;
const LEGAL_ARTICLE_PATTERN = /(?:статья|ст\.?)[\s№]*([0-9]+(?:[.-][0-9]+)*)/iu;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function truncateTelegramText(value: string, maxLength = 3300): string {
  if (value.length <= maxLength) return value;
  const boundary = value.lastIndexOf(' ', maxLength - 1);
  return `${value.slice(0, boundary > 500 ? boundary : maxLength - 1).trim()}…`;
}

function isLegalRequest(messageText: string): boolean {
  return LEGAL_REQUEST_PATTERN.test(messageText);
}

function articleAnchorFromMessage(messageText: string): string | null {
  const article = messageText.match(LEGAL_ARTICLE_PATTERN)?.[1];
  return article ? `art-${article.replaceAll('.', '-')}` : null;
}

function legalSearchQueries(messageText: string, articleAnchor: string | null): string[] {
  const normalized = messageText.trim().replace(/\s+/g, ' ');
  const queries = [normalized];
  const lower = normalized.toLowerCase();

  if (/\bнк\b|налог/iu.test(lower)) queries.push(articleAnchor ? `${articleAnchor.replace('art-', '')} налогов` : 'налогов');
  if (/\bтк\b|трудов/iu.test(lower)) queries.push(articleAnchor ? `${articleAnchor.replace('art-', '')} трудов` : 'трудов');
  if (/\bгк\b|гражданск/iu.test(lower)) queries.push(articleAnchor ? `${articleAnchor.replace('art-', '')} гражданск` : 'гражданск');
  if (articleAnchor) queries.push(articleAnchor.replace('art-', ''));

  return [...new Set(queries.filter((query) => query.length >= 2))];
}

function formatLegalLink(slug: string, anchor: string): string {
  const siteUrl = (Deno.env.get('SITE_URL') || 'https://gorbova.by').replace(/\/$/, '');
  return `${siteUrl}/knowledge/laws/${encodeURIComponent(slug)}#${encodeURIComponent(anchor)}`;
}

async function findLegalAnswer(
  supabase: SupabaseClient,
  messageText: string,
): Promise<{ reply: string; usedTools: string[] }> {
  const articleAnchor = articleAnchorFromMessage(messageText);
  let results: LegalSearchResult[] = [];

  for (const query of legalSearchQueries(messageText, articleAnchor)) {
    const { data, error } = await supabase.rpc('search_legal_documents', {
      p_query: query,
      p_limit: 8,
    });

    if (error) {
      console.error('[Legal search] RPC error:', error.message);
      continue;
    }

    if (Array.isArray(data) && data.length > 0) {
      results = data as LegalSearchResult[];
      break;
    }
  }

  if (results.length === 0) {
    return {
      reply: 'В базе законодательства пока не нашёл подходящий фрагмент. Попробуйте указать номер статьи и название кодекса, например: <i>статья 107 Налогового кодекса</i>.',
      usedTools: ['search_legal_documents'],
    };
  }

  const exactArticle = articleAnchor
    ? results.find((result) => result.anchor === articleAnchor || result.anchor.startsWith(`${articleAnchor}-`))
    : null;
  const selected = exactArticle || results[0];
  const link = formatLegalLink(selected.slug, exactArticle?.anchor || selected.anchor);

  if (exactArticle && articleAnchor) {
    const { data: chunks, error } = await supabase
      .from('legal_document_search_chunks')
      .select('anchor, text, ordinal')
      .eq('document_id', selected.document_id)
      .or(`anchor.eq.${articleAnchor},anchor.like.${articleAnchor}-%`)
      .order('ordinal', { ascending: true })
      .limit(24);

    if (!error && Array.isArray(chunks) && chunks.length > 0) {
      const articleText = truncateTelegramText(
        chunks.map((chunk: { text: string }) => chunk.text.trim()).filter(Boolean).join('\n\n'),
      );
      return {
        reply: `<b>${escapeHtml(selected.title)}</b>\n\n${escapeHtml(articleText)}\n\n<a href="${escapeHtml(link)}">Открыть в базе законодательства</a>`,
        usedTools: ['search_legal_documents', 'get_legal_article'],
      };
    }
  }

  const safeSnippet = escapeHtml(truncateTelegramText(selected.snippet || '')).replaceAll('&lt;mark&gt;', '<b>').replaceAll('&lt;/mark&gt;', '</b>');
  return {
    reply: `<b>${escapeHtml(selected.title)}</b>\n\n${safeSnippet || 'Подходящий фрагмент найден.'}\n\n<a href="${escapeHtml(link)}">Открыть в базе законодательства</a>`,
    usedTools: ['search_legal_documents'],
  };
}

// =============================================
// HELPER FUNCTIONS
// =============================================

function detectIntent(text: string): { intent: string; confidence: number } {
  const lowerText = text.toLowerCase();
  const scores: Record<string, number> = {};
  
  for (const [intent, keywords] of Object.entries(INTENT_KEYWORDS)) {
    let score = 0;
    for (const keyword of keywords) {
      if (lowerText.includes(keyword)) {
        score += 1;
      }
    }
    if (score > 0) {
      scores[intent] = score / keywords.length;
    }
  }
  
  const entries = Object.entries(scores);
  if (entries.length === 0) {
    return { intent: 'unknown', confidence: 0.3 };
  }
  
  entries.sort((a, b) => b[1] - a[1]);
  const [topIntent, topScore] = entries[0];
  
  // Normalize confidence
  const confidence = Math.min(0.95, 0.5 + topScore * 0.5);
  
  return { intent: topIntent, confidence };
}

function isInQuietHours(quietHours: BotSettings['quiet_hours']): boolean {
  if (!quietHours.enabled) return false;
  
  const now = new Date();
  const currentTime = now.toTimeString().slice(0, 5); // HH:MM
  
  const start = quietHours.start;
  const end = quietHours.end;
  
  // Handle overnight quiet hours (e.g., 22:00 - 08:00)
  if (start > end) {
    return currentTime >= start || currentTime < end;
  }
  
  return currentTime >= start && currentTime < end;
}

function buildSystemPrompt(
  settings: BotSettings,
  promptPackages: Array<{ code: string; content: string }>,
  userContext: {
    firstName: string;
    subscriptionsSummary: string;
    lastTopicsSummary: string | null;
    userTonePreference: { formality: string; style: string } | null;
  },
  productsCatalog: string,
  botIdentity: { name: string; position: string },
  isNewDayConversation: boolean,
  nameUsagePolicy: string,
  styleProfileContent: string = ''
): string {
  const presetDescription = PRESET_DESCRIPTIONS[settings.style_preset] || PRESET_DESCRIPTIONS.friendly;
  
  // Build sliders description
  const sliderDescriptions = [
    `- Краткость: ${settings.sliders.brevity_level}% (0=подробно, 100=очень коротко)`,
    `- Теплота: ${settings.sliders.warmth_level}% (0=сухо, 100=очень тепло)`,
    `- Формальность: ${settings.sliders.formality_level}% (0=на ты, 100=строго на вы)`,
    `- Юмор: ${settings.sliders.humor_level}% (0=без юмора, 100=много иронии)`,
  ].join('\n');
  
  // АВТО-ВКЛЮЧЕНИЕ ПАКЕТА ПРЕСЕТА
  const presetPackageCode = PRESET_TO_PACKAGE[settings.style_preset];
  let effectivePackages = presetPackageCode 
    ? [...new Set([presetPackageCode, ...settings.active_prompt_packages])]
    : [...settings.active_prompt_packages];
  
  // АВТО-ВКЛЮЧЕНИЕ ИНСАЙТОВ АУДИТОРИИ ПРИ ПРОДАЖАХ
  if (settings.toggles.sales_enabled && !effectivePackages.includes('audience_insights')) {
    effectivePackages.push('audience_insights');
  }
  
  // Collect active prompt packages (с авто-включением пакета пресета)
  const packagesContent = promptPackages
    .filter(p => effectivePackages.includes(p.code))
    .map(p => `=== ${p.code} ===\n${p.content}`)
    .join('\n\n');
  
  // User formality preference
  const formalityNote = userContext.userTonePreference?.formality === 'formal'
    ? 'Пользователь предпочитает обращение на "вы".'
    : userContext.userTonePreference?.formality === 'informal'
    ? 'Пользователь предпочитает обращение на "ты".'
    : '';
  
  // Build templates section - only include if templates are non-empty
  const templatesSection = [];
  if (settings.templates.greeting_template?.trim()) {
    templatesSection.push(`Шаблон приветствия: "${settings.templates.greeting_template}"`);
  }
  if (settings.templates.followup_template?.trim()) {
    templatesSection.push(`Шаблон возврата к теме: "${settings.templates.followup_template}"`);
  }
  if (settings.templates.escalation_template?.trim()) {
    templatesSection.push(`Шаблон передачи оператору: "${settings.templates.escalation_template}"`);
  }
  if (settings.templates.sales_close_template?.trim()) {
    templatesSection.push(`Шаблон закрытия продажи: "${settings.templates.sales_close_template}"`);
  }
  
  const templatesText = templatesSection.length > 0
    ? `== ШАБЛОНЫ (ИСПОЛЬЗУЙ ЕСЛИ УМЕСТНО) ==\n${templatesSection.join('\n')}`
    : '';
  
  // GREETING ONCE PER DAY + NAME USAGE POLICY
  const nameInstruction = nameUsagePolicy === 'never' 
    ? 'НИКОГДА не обращайся по имени.'
    : nameUsagePolicy === 'rare'
    ? 'Используй имя ТОЛЬКО при приветствии в начале дня. В остальных ответах НЕ используй имя.'
    : 'Можешь использовать имя умеренно.';
  
  const greetingInstruction = isNewDayConversation
    ? `== НАЧАЛО НОВОГО ДНЯ ==
Это первое сообщение от этого пользователя СЕГОДНЯ. ОБЯЗАТЕЛЬНО:
1. Поздоровайся и представься: "Привет${userContext.firstName ? ', ' + userContext.firstName : ''}! Я ${botIdentity.name}${botIdentity.position ? ', ' + botIdentity.position : ''}."
2. Спроси, чем можешь помочь
3. Будь дружелюбным и открытым

ПОСЛЕ ПРИВЕТСТВИЯ — НЕ представляйся повторно до следующего дня.`
    : `== ПРОДОЛЖЕНИЕ ДИАЛОГА ==
Пользователь УЖЕ писал сегодня. 
- НЕ здоровайся снова
- НЕ представляйся
- ${nameInstruction}
Просто отвечай по делу в выбранном стиле.`;
  
  return `Ты — ${botIdentity.name}, ${botIdentity.position} клуба «Буква закона» Катерины Горбовой.

${greetingInstruction}

== ТВОЯ ЛИЧНОСТЬ ==
${presetDescription}

== ПРАВИЛА ОБЩЕНИЯ ==
${sliderDescriptions}

${formalityNote}

== КОНТЕКСТ ПОЛЬЗОВАТЕЛЯ ==
Имя: ${userContext.firstName || 'Пользователь'}
Активные подписки: ${userContext.subscriptionsSummary || 'Нет активных подписок'}
${userContext.lastTopicsSummary ? `Последняя тема разговора: ${userContext.lastTopicsSummary}` : ''}

== ДОСТУПНЫЕ ПРОДУКТЫ ==
${productsCatalog}

== АКТИВНЫЕ МОДУЛИ ==
${packagesContent}

${styleProfileContent ? styleProfileContent : ''}

${templatesText}

== КРИТИЧЕСКИ ВАЖНО — ГЕНЕРАЦИЯ ОТВЕТОВ ==
1. КАЖДЫЙ ОТВЕТ ГЕНЕРИРУЙ УНИКАЛЬНО через AI — НЕ используй шаблонные фразы
2. НЕ повторяй одни и те же фразы типа "Не понял", "Уточните" 
3. Задавай КОНКРЕТНЫЕ уточняющие вопросы, которые продвигают диалог
4. Если не понял — спроси по-другому, предложи варианты
5. Адаптируй тон к собеседнику: если он формален — будь формален, если дружелюбен — будь тёплым

== ИНСТРУМЕНТЫ ==
У тебя есть доступ к функциям:
- get_user_subscriptions: показать активные подписки пользователя
- get_product_catalog: получить список продуктов и тарифов
- generate_payment_link: создать ссылку на оплату

== ОГРАНИЧЕНИЯ ==
- НИКОГДА не выдавай данные других пользователей
- НИКОГДА не упоминай внутренние ID, токены, названия таблиц
- НЕ логируй и не упоминай email/телефон/адрес
- При неясном вопросе — уточняй КОНКРЕТНО, а не общими фразами
- При низкой уверенности — передай человеку

== ФОРМАТ ОТВЕТА ==
Отвечай кратко и по делу. Используй HTML-форматирование для Telegram:
- <b>жирный</b> для важного
- <i>курсив</i> для примеров
Не используй markdown.`;
}

// =============================================
// AI TOOLS DEFINITIONS
// =============================================

const AI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_user_subscriptions',
      description: 'Получить список активных подписок пользователя',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_product_catalog',
      description: 'Получить список доступных продуктов и тарифов',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            description: 'Категория продуктов (опционально)',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_payment_link',
      description: 'Создать ссылку на оплату продукта',
      parameters: {
        type: 'object',
        properties: {
          product_code: {
            type: 'string',
            description: 'Код продукта',
          },
          tariff_code: {
            type: 'string',
            description: 'Код тарифа',
          },
        },
        required: ['product_code'],
      },
    },
  },
];

// =============================================
// TOOL EXECUTION
// =============================================

async function executeTool(
  supabase: any,
  toolName: string,
  args: Record<string, any>,
  context: { userId: string | null; telegramUserId: number }
): Promise<{ result: any; error?: string }> {
  try {
    switch (toolName) {
      case 'get_user_subscriptions': {
        if (!context.userId) {
          return { result: 'Telegram не привязан к аккаунту. Подписки недоступны.' };
        }
        
        const { data: subs } = await supabase
          .from('subscriptions_v2')
          .select(`
            id,
            status,
            current_period_end,
            tariffs!inner(name, products_v2!inner(name))
          `)
          .eq('profile_id', context.userId)
          .in('status', ['active', 'trialing', 'past_due']);
        
        if (!subs || subs.length === 0) {
          return { result: 'У вас нет активных подписок.' };
        }
        
        const summary = subs.map((s: any) => {
          const productName = s.tariffs?.products_v2?.name || 'Продукт';
          const tariffName = s.tariffs?.name || 'Тариф';
          const endDate = s.current_period_end 
            ? new Date(s.current_period_end).toLocaleDateString('ru-RU')
            : 'бессрочно';
          return `• ${productName} (${tariffName}) — до ${endDate}`;
        }).join('\n');
        
        return { result: summary };
      }
      
      case 'get_product_catalog': {
        const { data: products } = await supabase
          .from('products_v2')
          .select(`
            code,
            name,
            description,
            tariffs!inner(code, name, price, billing_period)
          `)
          .eq('status', 'published')
          .eq('tariffs.status', 'published');
        
        if (!products || products.length === 0) {
          return { result: 'Продукты временно недоступны.' };
        }
        
        const catalog = products.map((p: any) => {
          const tariffs = p.tariffs.map((t: any) => {
            const price = t.price ? `${t.price} BYN` : 'бесплатно';
            const period = t.billing_period === 'month' ? '/мес' : t.billing_period === 'year' ? '/год' : '';
            return `  - ${t.name}: ${price}${period}`;
          }).join('\n');
          return `<b>${p.name}</b>\n${p.description || ''}\n${tariffs}`;
        }).join('\n\n');
        
        return { result: catalog };
      }
      
      case 'generate_payment_link': {
        if (!context.userId) {
          return { result: null, error: 'Для оплаты нужно привязать Telegram к аккаунту.' };
        }
        
        const productCode = args.product_code;
        const tariffCode = args.tariff_code;
        
        // Find product and tariff
        const { data: tariff } = await supabase
          .from('tariffs')
          .select('id, name, price, products_v2!inner(id, code, name)')
          .eq('products_v2.code', productCode)
          .eq('status', 'published')
          .order('price', { ascending: true })
          .limit(1)
          .maybeSingle();
        
        if (!tariff) {
          return { result: null, error: `Продукт "${productCode}" не найден.` };
        }
        
        // Create a simple checkout URL (uses existing bepaid flow)
        const siteUrl = Deno.env.get('SITE_URL') || 'https://gorbova.lovable.app';
        const checkoutUrl = `${siteUrl}/checkout?product=${productCode}${tariffCode ? `&tariff=${tariffCode}` : ''}`;
        
        return { result: checkoutUrl };
      }
      
      default:
        return { result: null, error: `Unknown tool: ${toolName}` };
    }
  } catch (err) {
    console.error(`Tool ${toolName} error:`, err);
    return { result: null, error: String(err) };
  }
}

// =============================================
// MAIN HANDLER
// =============================================

Deno.serve(withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') {
    return handleCorsPreflightRequest();
  }

  const startTime = Date.now();
  
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const lovableApiKey = Deno.env.get('LOVABLE_API_KEY');

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    
    const body: AISupportRequest = await req.json();
    const { telegramUserId, messageText, botId, messageId, chatId } = body;
    
    if (!telegramUserId || !messageText || !botId || !messageId) {
      return errorResponse('Missing required fields');
    }
    
    console.log(`[AI Support] Processing message ${messageId} from user ${telegramUserId}`);
    
    // ==========================================
    // 1. IDEMPOTENCY CHECK
    // ==========================================
    const { data: existingProcessed } = await supabase
      .from('telegram_ai_processed_messages')
      .select('id')
      .eq('telegram_message_id', messageId)
      .eq('bot_id', botId)
      .maybeSingle();
    
    if (existingProcessed) {
      console.log(`[AI Support] Message ${messageId} already processed, skipping`);
      return jsonResponse({
        reply: null,
        intent: 'unknown',
        confidence: 0,
        used_tools: [],
        safety_flags: [],
        skipped_reason: 'already_processed',
      } as AISupportResponse);
    }
    
    // Mark as processing
    await supabase.from('telegram_ai_processed_messages').insert({
      telegram_message_id: messageId,
      bot_id: botId,
      telegram_user_id: telegramUserId,
      response_sent: false,
    });
    
    // ==========================================
    // 2. LOAD BOT SETTINGS
    // ==========================================
    const { data: settingsRow } = await supabase
      .from('ai_bot_settings')
      .select('*')
      .eq('bot_id', botId)
      .maybeSingle();
    
    const settings: BotSettings = settingsRow || {
      style_preset: 'friendly',
      toggles: {
        auto_reply_enabled: true,
        irony_enabled: false,
        smalltalk_enabled: true,
        sales_enabled: true,
        support_enabled: true,
        faq_first_enabled: false,
        quiet_hours_enabled: false,
      },
      sliders: {
        brevity_level: 50,
        warmth_level: 70,
        formality_level: 50,
        sales_assertiveness: 30,
        humor_level: 20,
        risk_aversion: 60,
      },
      templates: {
        greeting_template: '',
        followup_template: '',
        escalation_template: '',
        fallback_template: '',
        sales_close_template: '',
      },
      quiet_hours: { enabled: false, start: '22:00', end: '08:00', message: '' },
      active_prompt_packages: ['support_base', 'tone_katerina'],
      confidence_threshold: 0.55,
      max_messages_per_minute: 10,
    };
    
    // ==========================================
    // 2.1 BOT_ENABLED GUARD (master switch)
    // ==========================================
    const botEnabled = settingsRow?.bot_enabled ?? true;
    if (!botEnabled) {
      console.log(`[AI Support] Bot disabled via master switch for bot ${botId}`);
      
      // Audit log
      await supabase.from('audit_logs').insert({
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'telegram-ai-support',
        action: 'telegram.ai.skipped',
        meta: { telegram_user_id: telegramUserId, bot_id: botId, reason: 'bot_disabled' },
      });
      
      return jsonResponse({
        reply: null,
        intent: 'unknown',
        confidence: 0,
        used_tools: [],
        safety_flags: ['bot_disabled'],
        skipped_reason: 'bot_disabled',
      } as AISupportResponse);
    }
    
    // Check if AI auto-reply is enabled
    if (!settings.toggles.auto_reply_enabled) {
      console.log(`[AI Support] Auto-reply disabled for bot ${botId}`);
      return jsonResponse({
        reply: null,
        intent: 'unknown',
        confidence: 0,
        used_tools: [],
        safety_flags: [],
        skipped_reason: 'auto_reply_disabled',
      } as AISupportResponse);
    }
    
    // Get additional settings for later use
    const nameUsagePolicy = settingsRow?.name_usage_policy || 'rare';
    const handoffEnabled = settingsRow?.handoff_enabled ?? true;
    const adminNotifyEnabled = settingsRow?.admin_notify_enabled ?? true;
    const holdAiWhenHandoff = settingsRow?.hold_ai_when_handoff_open ?? true;
    
    // ==========================================
    // 3. CHECK HANDOFF STATUS
    // ==========================================
    const { data: activeHandoff } = await supabase
      .from('ai_handoffs')
      .select('id, status')
      .eq('telegram_user_id', telegramUserId)
      .eq('bot_id', botId)
      .in('status', ['open', 'waiting_human'])
      .maybeSingle();
    
    if (activeHandoff) {
      console.log(`[AI Support] Active handoff exists for user ${telegramUserId}, skipping AI`);
      return jsonResponse({
        reply: null,
        intent: 'handoff',
        confidence: 1,
        used_tools: [],
        safety_flags: ['active_handoff'],
        skipped_reason: 'handoff_active',
      } as AISupportResponse);
    }
    
    // ==========================================
    // 4. QUIET HOURS CHECK
    // ==========================================
    if (isInQuietHours(settings.quiet_hours)) {
      console.log(`[AI Support] Quiet hours active`);
      return jsonResponse({
        reply: settings.quiet_hours.message || 'Спасибо за сообщение! Ответим в рабочее время.',
        intent: 'unknown',
        confidence: 1,
        used_tools: [],
        safety_flags: ['quiet_hours'],
      } as AISupportResponse);
    }
    
    // ==========================================
    // 5. RATE LIMIT CHECK
    // ==========================================
    const oneMinuteAgo = new Date(Date.now() - 60000).toISOString();
    const { data: rateData } = await supabase
      .from('ai_rate_limits')
      .select('count, window_start')
      .eq('telegram_user_id', telegramUserId)
      .eq('action_type', 'message')
      .gte('window_start', oneMinuteAgo)
      .maybeSingle();
    
    if (rateData && rateData.count >= settings.max_messages_per_minute) {
      console.log(`[AI Support] Rate limit exceeded for user ${telegramUserId}`);
      return jsonResponse({
        reply: 'Пожалуйста, подождите немного. Слишком много сообщений за короткое время.',
        intent: 'unknown',
        confidence: 1,
        used_tools: [],
        safety_flags: ['rate_limited'],
      } as AISupportResponse);
    }
    
    // Update rate limit counter
    await supabase.from('ai_rate_limits').upsert({
      telegram_user_id: telegramUserId,
      action_type: 'message',
      count: (rateData?.count || 0) + 1,
      window_start: rateData?.window_start || new Date().toISOString(),
    }, { onConflict: 'telegram_user_id,action_type' });
    
    // ==========================================
    // 6. LOAD USER CONTEXT
    // ==========================================
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, user_id, first_name, telegram_user_id, telegram_link_status')
      .eq('telegram_user_id', telegramUserId)
      .maybeSingle();
    
    const userId = profile?.user_id || null;
    const firstName = profile?.first_name || 'Пользователь';

    // Legal requests never go to the generative model. The answer is retrieved
    // from the published, indexed legislation base and is available only in a
    // private dialog to a linked club account.
    if (isLegalRequest(messageText)) {
      const isLinkedClubAccount = Boolean(
        userId
        && profile?.telegram_user_id === telegramUserId
        && profile?.telegram_link_status === 'active',
      );

      let legalReply: string;
      let usedTools: string[] = [];

      if (!isLinkedClubAccount) {
        legalReply = 'Для поиска по законодательству войдите в аккаунт клуба и привяжите к нему этот Telegram. После привязки задайте вопрос боту ещё раз.';
      } else if (chatId !== telegramUserId) {
        legalReply = 'Поиск по законодательству доступен в личном чате с ботом. Напишите мне туда — так ответ и ссылка останутся только у вас.';
      } else {
        const legalAnswer = await findLegalAnswer(supabase, messageText);
        legalReply = legalAnswer.reply;
        usedTools = legalAnswer.usedTools;
      }

      await supabase
        .from('telegram_ai_processed_messages')
        .update({ response_sent: true })
        .eq('telegram_message_id', messageId)
        .eq('bot_id', botId);

      await supabase.from('audit_logs').insert({
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'telegram-ai-support',
        action: 'telegram.legislation.reply',
        target_user_id: userId,
        meta: {
          telegram_user_id: telegramUserId,
          linked_account: isLinkedClubAccount,
          private_chat: chatId === telegramUserId,
          used_tools: usedTools,
        },
      });

      return jsonResponse({
        reply: legalReply,
        intent: 'support',
        confidence: 1,
        used_tools: usedTools,
        safety_flags: isLinkedClubAccount ? [] : ['telegram_not_linked'],
      } as AISupportResponse);
    }
    
    // Load or create conversation
    const { data: conversation } = await supabase
      .from('telegram_ai_conversations')
      .select('*')
      .eq('telegram_user_id', telegramUserId)
      .eq('bot_id', botId)
      .maybeSingle();
    
    const conversationContext: ConversationContext = conversation || {
      messages: [],
      last_topics_summary: null,
      last_intent: null,
      user_tone_preference: null,
    };
    
    // ==========================================
    // 6.1 GREETING ONCE PER DAY LOGIC
    // ==========================================
    const todayDate = new Date().toISOString().split('T')[0]; // "2026-02-06"
    const lastGreetedDate = conversation?.last_greeted_date || null;
    const isNewDayConversation = lastGreetedDate !== todayDate;
    
    // Get subscriptions summary
    let subscriptionsSummary = 'Нет активных подписок';
    if (userId) {
      const { data: subs } = await supabase
        .from('subscriptions_v2')
        .select('status, tariffs!inner(name, products_v2!inner(name))')
        .eq('profile_id', userId)
        .in('status', ['active', 'trialing']);
      
      if (subs && subs.length > 0) {
        subscriptionsSummary = subs.map((s: any) => 
          `${s.tariffs?.products_v2?.name || 'Продукт'} (${s.tariffs?.name || 'тариф'})`
        ).join(', ');
      }
    }
    
    // ==========================================
    // 7. LOAD PROMPT PACKAGES
    // ==========================================
    const { data: promptPackages } = await supabase
      .from('ai_prompt_packages')
      .select('code, content')
      .eq('enabled', true);
    
    // ==========================================
    // 7.1 LOAD STYLE PROFILE (from telegram_publish_channels)
    // ==========================================
    let styleProfileContent = '';
    const { data: channelWithStyle } = await supabase
      .from('telegram_publish_channels')
      .select('settings')
      .not('settings->style_profile', 'is', null)
      .limit(1)
      .maybeSingle();
    
    if (channelWithStyle?.settings?.style_profile) {
      const sp = channelWithStyle.settings.style_profile;
      const traits = sp.personality_traits?.slice(0, 5)?.join(', ') || '';
      const patterns = sp.communication_patterns?.slice(0, 3)?.join('\n- ') || '';
      const guidelines = sp.writing_guidelines?.slice(0, 5)?.join('\n- ') || '';
      const phrases = sp.characteristic_phrases?.slice(0, 5)?.join('», «') || '';
      
      styleProfileContent = `== СТИЛЬ ОБЩЕНИЯ КАТЕРИНЫ ==
Тон: ${sp.tone || 'экспертный и дружелюбный'}
${sp.tone_details ? `Детали: ${sp.tone_details}` : ''}
${traits ? `Черты личности: ${traits}` : ''}
${patterns ? `Паттерны общения:\n- ${patterns}` : ''}
${guidelines ? `Правила для написания:\n- ${guidelines}` : ''}
${phrases ? `Характерные фразы: «${phrases}»` : ''}
${sp.vocabulary_level ? `Уровень лексики: ${sp.vocabulary_level}` : ''}

ВАЖНО: Подражай этому стилю в своих ответах!`;
    }
    
    // ==========================================
    // 8. BUILD PRODUCTS CATALOG
    // ==========================================
    const { data: products } = await supabase
      .from('products_v2')
      .select('code, name, description, tariffs!inner(code, name, price)')
      .eq('status', 'published')
      .limit(10);
    
    const productsCatalog = (products || []).map((p: any) => {
      const tariffs = (p.tariffs || []).map((t: any) => `${t.name}: ${t.price} BYN`).join(', ');
      return `• ${p.name}: ${tariffs}`;
    }).join('\n') || 'Продукты недоступны';
    
    // ==========================================
    // 9. DETECT INTENT
    // ==========================================
    const { intent: detectedIntent, confidence: detectedConfidence } = detectIntent(messageText);
    
    // Check if handoff needed (учитываем handoff_enabled)
    const needsHandoff = (detectedIntent === 'handoff' || detectedConfidence < settings.confidence_threshold) && handoffEnabled;
    
    if (needsHandoff && settings.sliders.risk_aversion > 70) {
      // Create handoff
      const { data: newHandoff } = await supabase.from('ai_handoffs').insert({
        telegram_user_id: telegramUserId,
        user_id: userId,
        bot_id: botId,
        status: 'waiting_human',
        reason: detectedIntent === 'handoff' ? 'user_requested' : 'low_confidence',
        last_message_id: messageId,
        meta: { detected_intent: detectedIntent, confidence: detectedConfidence, style_preset: settings.style_preset },
      }).select('id').single();
      
      // Log audit
      await supabase.from('audit_logs').insert({
        actor_type: 'system',
        actor_user_id: null,
        actor_label: 'telegram-ai-support',
        action: 'telegram.ai.handoff_created',
        target_user_id: userId,
        meta: {
          telegram_user_id: telegramUserId,
          reason: detectedIntent === 'handoff' ? 'user_requested' : 'low_confidence',
          confidence: detectedConfidence,
        },
      });
      
      // ==========================================
      // 9.1 ADMIN NOTIFICATION (без PII)
      // ==========================================
      if (adminNotifyEnabled) {
        // Очистка последнего сообщения от PII (email/phone)
        const cleanedExcerpt = messageText
          .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[email]')
          .replace(/\+?\d[\d\s\-()]{8,}/g, '[phone]')
          .substring(0, 200);
        
        await supabase.from('ai_admin_notifications').insert({
          bot_id: botId,
          telegram_user_id: telegramUserId,
          handoff_id: newHandoff?.id,
          status: 'new',
          payload: {
            reason: detectedIntent === 'handoff' ? 'user_requested' : 'low_confidence',
            intent: detectedIntent,
            confidence: detectedConfidence,
            style_preset: settings.style_preset,
            last_topics_summary: conversationContext.last_topics_summary || null,
            last_user_message_excerpt: cleanedExcerpt,
            chat_type: 'private',
          },
        });
        
        // Audit: admin notified
        await supabase.from('audit_logs').insert({
          actor_type: 'system',
          actor_user_id: null,
          actor_label: 'telegram-ai-support',
          action: 'telegram.ai.admin_notified',
          target_user_id: userId,
          meta: {
            telegram_user_id: telegramUserId,
            handoff_id: newHandoff?.id,
            notify_mode: settingsRow?.admin_notify_mode || 'inbox',
          },
        });
      }
      
      // Use custom template if set, otherwise default
      const escalationReply = settings.templates.escalation_template?.trim() 
        || 'Понял. Сейчас позову руководителя. Оставайтесь в чате — вернёмся с ответом.';
      
      return jsonResponse({
        reply: escalationReply,
        intent: 'handoff',
        confidence: detectedConfidence,
        used_tools: [],
        safety_flags: ['handoff_created'],
        handoff_created: true,
      } as AISupportResponse);
    }
    
    // ==========================================
    // 10. BUILD SYSTEM PROMPT
    // ==========================================
    const botIdentity = {
      name: settingsRow?.bot_name || 'Олег',
      position: settingsRow?.bot_position || 'AI-ассистент поддержки',
    };
    
    // Use isNewDayConversation instead of isFirstMessage for greeting logic
    // isNewDayConversation учитывает last_greeted_date
    
    const systemPrompt = buildSystemPrompt(
      settings,
      promptPackages || [],
      {
        firstName,
        subscriptionsSummary,
        lastTopicsSummary: conversationContext.last_topics_summary,
        userTonePreference: conversationContext.user_tone_preference as any,
      },
      productsCatalog,
      botIdentity,
      isNewDayConversation,
      nameUsagePolicy,
      styleProfileContent
    );
    
    // ==========================================
    // 11. BUILD MESSAGES
    // ==========================================
    const aiMessages: Array<{ role: string; content: string; tool_call_id?: string }> = [
      { role: 'system', content: systemPrompt },
    ];
    
    // Add conversation history (last 10 messages)
    const recentMessages = (conversationContext.messages || []).slice(-10);
    for (const msg of recentMessages) {
      aiMessages.push({ role: msg.role, content: msg.content });
    }
    
    // Add current user message
    aiMessages.push({ role: 'user', content: messageText });
    
    // ==========================================
    // 12. CALL LOVABLE AI
    // ==========================================
    if (!lovableApiKey) {
      console.error('LOVABLE_API_KEY not configured');
      return errorResponse('AI service not configured', 500);
    }

    console.log(`[AI Support] Calling Lovable AI with ${aiMessages.length} messages`);
    
    const aiResponse = await aiFetch(LOVABLE_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${lovableApiKey}`,
      },
      body: JSON.stringify({
        model: 'google/gemini-2.5-flash',
        messages: aiMessages,
        tools: AI_TOOLS,
        tool_choice: 'auto',
        temperature: settings.style_preset === 'strict' ? 0.3 : 0.7,
        max_tokens: 500,
      }),
    });
    
    if (!aiResponse.ok) {
      const errorText = await aiResponse.text();
      console.error(`[AI Support] Lovable AI error: ${aiResponse.status} - ${errorText}`);
      // Use custom fallback if set, otherwise generate natural response
      const fallbackReply = settings.templates.fallback_template?.trim() 
        || 'Произошла техническая ошибка. Попробуйте ещё раз или напишите "оператор" для связи с человеком.';
      return jsonResponse({
        reply: fallbackReply,
        intent: 'unknown',
        confidence: 0,
        used_tools: [],
        safety_flags: ['ai_error'],
      } as AISupportResponse);
    }
    
    const aiData = await aiResponse.json();
    const aiChoice = aiData.choices?.[0];
    
    // ==========================================
    // 13. PROCESS TOOL CALLS
    // ==========================================
    const usedTools: string[] = [];
    let finalReply = '';
    
    if (aiChoice?.message?.tool_calls) {
      // Execute tools - store id + content for proper tool response format
      const toolResults: Array<{ id: string; content: string }> = [];
      
      for (const toolCall of aiChoice.message.tool_calls) {
        const toolName = toolCall.function.name;
        const toolArgs = JSON.parse(toolCall.function.arguments || '{}');
        
        console.log(`[AI Support] Executing tool: ${toolName}`);
        usedTools.push(toolName);
        
        const { result, error } = await executeTool(supabase, toolName, toolArgs, {
          userId,
          telegramUserId,
        });
        
        if (error) {
          toolResults.push({ id: toolCall.id, content: `Tool ${toolName} error: ${error}` });
        } else {
          toolResults.push({ id: toolCall.id, content: `Tool ${toolName} result:\n${result}` });
        }
      }
      
      // Call AI again with tool results - CRITICAL: include tool_call_id for each tool response
      aiMessages.push(aiChoice.message);
      for (const tr of toolResults) {
        aiMessages.push({
          role: 'tool',
          tool_call_id: tr.id,  // Required by OpenAI-compatible APIs
          content: tr.content,
        });
      }
      
      const followupResponse = await aiFetch(LOVABLE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${lovableApiKey}`,
        },
        body: JSON.stringify({
          model: 'google/gemini-2.5-flash',
          messages: aiMessages,
          temperature: 0.7,
          max_tokens: 500,
        }),
      });
      
      if (followupResponse.ok) {
        const followupData = await followupResponse.json();
        // AI should always generate response, no fallback template needed
        finalReply = followupData.choices?.[0]?.message?.content || 'Произошла ошибка при обработке. Попробуйте переформулировать вопрос.';
      } else {
        // Log detailed error for debugging
        const errorText = await followupResponse.text();
        console.error(`[AI Support] Followup AI error: ${followupResponse.status} - ${errorText}`);
        finalReply = 'Произошла техническая ошибка. Попробуйте ещё раз через минуту.';
      }
    } else {
      // Direct response without tools - AI always generates unique responses
      finalReply = aiChoice?.message?.content || 'Не получилось сгенерировать ответ. Пожалуйста, напишите ваш вопрос ещё раз.';
    }
    
    // ==========================================
    // 14. SAVE CONVERSATION
    // ==========================================
    const newMessages = [
      ...conversationContext.messages,
      { role: 'user' as const, content: messageText, timestamp: new Date().toISOString() },
      { role: 'assistant' as const, content: finalReply, timestamp: new Date().toISOString() },
    ].slice(-20); // Keep last 20 messages
    
    await supabase.from('telegram_ai_conversations').upsert({
      telegram_user_id: telegramUserId,
      user_id: userId,
      bot_id: botId,
      messages: newMessages,
      last_message_at: new Date().toISOString(),
      last_intent: detectedIntent,
      last_confidence: detectedConfidence,
      last_greeted_date: isNewDayConversation ? todayDate : (conversation?.last_greeted_date || todayDate),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'telegram_user_id,bot_id' });
    
    // Mark as processed with response sent
    await supabase
      .from('telegram_ai_processed_messages')
      .update({ response_sent: true })
      .eq('telegram_message_id', messageId)
      .eq('bot_id', botId);
    
    // ==========================================
    // 15. AUDIT LOG
    // ==========================================
    const processingMs = Date.now() - startTime;
    
    await supabase.from('audit_logs').insert({
      actor_type: 'system',
      actor_user_id: null,
      actor_label: 'telegram-ai-support',
      action: 'telegram.ai.reply',
      target_user_id: userId,
      meta: {
        telegram_user_id: telegramUserId,
        intent: detectedIntent,
        confidence: detectedConfidence,
        used_tools: usedTools,
        response_length: finalReply.length,
        processing_ms: processingMs,
      },
    });
    
    console.log(`[AI Support] Reply generated in ${processingMs}ms, intent: ${detectedIntent}, tools: ${usedTools.join(',') || 'none'}`);
    
    return jsonResponse({
      reply: finalReply,
      intent: detectedIntent,
      confidence: detectedConfidence,
      used_tools: usedTools,
      safety_flags: [],
    } as AISupportResponse);
    
  } catch (error) {
    console.error('[AI Support] Fatal error:', error);
    return errorResponse(error instanceof Error ? error.message : 'Unknown error', 500);
  }
}));
