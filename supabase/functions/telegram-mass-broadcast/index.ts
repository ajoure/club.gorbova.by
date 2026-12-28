import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { assertBroadcastEmailActivityReady } from '../_shared/broadcastEmailActivity.ts';
import { resolveBroadcastFunnelReachability } from '../_shared/broadcastFunnelSegment.ts';
import { parseTelegramFunnelSegment } from '../_shared/telegram-funnel-segments.ts';
import { drainFunnelQueue } from '../_shared/telegram-funnel.ts';
import { evaluateWebinarBroadcastGuards as evaluateBroadcastGuards } from "./webinarRegistration.ts";
import { filterUsersByWebinarRegistration } from "./webinarRegistration.ts";
import { prepareAnalyticsDeliveries, prepareAnalyticsTracking } from "./boundedAnalytics.ts";
import { preserveQuestionnaireUrls, questionnaireProtectedUrls as questionnaireProtectedUrlsForRequest } from './questionnaireLinks.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { parseAdditionalTelegramButton, telegramUrlKeyboard, type TelegramUrlButton } from './broadcastButtons.ts';
import { resolveSystemTokens, extractUsedTokens } from '../_shared/systemTokens.ts';
import { resolveCustomFieldTokens, extractCustomFieldTokenIds } from '../_shared/customFieldTokens.ts';
import { auditBlockedAttempt } from '../_shared/broadcast-guards.ts';
import { filterUsersByEducationCondition } from '../_shared/broadcastEducation.ts';
import { isValidAudienceRule, shouldAppendAdministrators } from './audienceBoundary.ts';
import {
  applyAnalyticsOutcomes,
  ensureAnalyticsLinks,
  ensureBroadcastAnalyticsContext,
  extractTelegramLinks,
  instrumentTelegramText,
  trackedTelegramButtonUrl,
  type AnalyticsOutcome,
} from '../_shared/broadcastAnalytics.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

async function telegramRequest(botToken: string, method: string, params?: Record<string, unknown>) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return response.json();
}

async function telegramUploadMedia(
  botToken: string,
  method: string,
  chatId: string | number,
  mediaType: string,
  fileBuffer: ArrayBuffer,
  fileName: string,
  caption?: string,
  keyboard?: unknown
) {
  const formData = new FormData();
  formData.append('chat_id', String(chatId));
  
  const blob = new Blob([fileBuffer]);
  formData.append(mediaType, blob, fileName);
  
  if (caption) {
    formData.append('caption', caption);
    formData.append('parse_mode', 'Markdown');
  }
  
  if (keyboard) {
    formData.append('reply_markup', JSON.stringify(keyboard));
  }

  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    body: formData,
  });
  return response.json();
}

interface AudienceRule {
  product_id?: string;
  tariff_ids?: string[];
  mode?: 'purchased' | 'active_access';
}

interface BroadcastFilters {
  // Legacy
  hasActiveSubscription?: boolean;
  productId?: string;
  productIds?: string[];
  tariffId?: string;
  tariffIds?: string[];
  clubId?: string;
  // New schema
  include?: (AudienceRule | string)[];
  exclude?: (AudienceRule | string)[];
  club_ids?: string[];
  club_membership?: 'current' | 'ever' | 'any';
  bot_ids?: string[];
  direct_user_ids?: string[];
  education?: Record<string, unknown>;
  webinar_registration?: Record<string, unknown>;
  funnel_segment?: unknown;
  channel?: 'telegram' | 'email' | 'any';
}

/**
 * Resolve standard contact tokens in a message template.
 */
function resolveContactTokens(
  text: string,
  profile: { full_name?: string | null; first_name?: string | null; last_name?: string | null; email?: string | null; phone?: string | null; telegram_username?: string | null }
): string {
  if (!text.includes('{{')) return text;
  
  const fullName = profile.full_name || '';
  const parts = fullName.split(/\s+/);
  const firstName = profile.first_name || parts[0] || '';
  const lastName = profile.last_name || parts.slice(1).join(' ') || '';

  return text
    // Legacy unprefixed
    .replace(/\{\{full_name\}\}/g, fullName)
    .replace(/\{\{first_name\}\}/g, firstName)
    .replace(/\{\{last_name\}\}/g, lastName)
    .replace(/\{\{name\}\}/g, fullName)
    .replace(/\{\{email\}\}/g, profile.email || '')
    .replace(/\{\{phone\}\}/g, profile.phone || '')
    .replace(/\{\{telegram_username\}\}/g, profile.telegram_username || '')
    // Canonical prefixed (Sprint canonical picker)
    .replace(/\{\{contact\.full_name\}\}/g, fullName)
    .replace(/\{\{contact\.first_name\}\}/g, firstName)
    .replace(/\{\{contact\.last_name\}\}/g, lastName)
    .replace(/\{\{contact\.email\}\}/g, profile.email || '')
    .replace(/\{\{contact\.phone\}\}/g, profile.phone || '')
    .replace(/\{\{contact\.telegram_username\}\}/g, profile.telegram_username || '');
}

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  try {
    // NOTE: this 'supabase' is a SERVICE_ROLE client (RLS bypass).
    // Required by resolveCustomFieldTokens and direct table queries.
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    // ===== Auth path resolution =====
    // (A) System actor (scheduled dispatcher), or (B) authenticated contact-center manager.
    const authHeader = req.headers.get('Authorization');
    const systemActor = req.headers.get('x-system-actor');
    const internalSecretHeader = req.headers.get('x-broadcast-internal-secret');
    const internalSecretEnv =
      Deno.env.get('BROADCAST_INTERNAL_SECRET') ||
      Deno.env.get('BROADCAST_FORCE_SECRET') ||
      '';

    let isSystemActor = false;
    let user: { id: string } | null = null;

    if (systemActor || internalSecretHeader) {
      const bearerSecret = authHeader?.startsWith('Bearer ')
        ? authHeader.replace('Bearer ', '')
        : '';
      const providedSecret = internalSecretHeader || bearerSecret;
      if (
        systemActor !== 'broadcast-dispatcher' ||
        !internalSecretEnv ||
        providedSecret !== internalSecretEnv
      ) {
        console.warn('[telegram-broadcast] system bypass rejected', {
          actor: systemActor,
          has_secret: !!providedSecret,
        });
        return new Response(
          JSON.stringify({ error: 'Доступ к системной отправке запрещён' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      isSystemActor = true;
    } else {
      if (!authHeader) {
        return new Response(
          JSON.stringify({ error: 'Требуется авторизация' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const token = authHeader.replace('Bearer ', '');
      const { data: { user: authedUser }, error: authError } = await supabase.auth.getUser(token);
      if (authError || !authedUser) {
        return new Response(
          JSON.stringify({ error: 'Сессия недействительна' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const [{ data: canManage }, { data: isAdmin }, { data: isSuperAdmin }] = await Promise.all([
        supabase.rpc('has_admin_section_access', {
          _user_id: authedUser.id,
          _section_code: 'communication',
          _min_level: 'manage',
        }),
        supabase.rpc('has_role_v2', { _user_id: authedUser.id, _role_code: 'admin' }),
        supabase.rpc('has_role_v2', { _user_id: authedUser.id, _role_code: 'super_admin' }),
      ]);
      if (!canManage && !isAdmin && !isSuperAdmin) {
        return new Response(
          JSON.stringify({ error: 'Недостаточно прав для управления рассылками' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      user = { id: authedUser.id };
    }

    // Funnel launches use the SAME authenticated communication boundary. No system/user supplied actor bypass.
    if ((req.headers.get('content-type') || '').includes('application/json')) {
      const funnelRequest = await req.clone().json().catch(() => null);
      if (funnelRequest?.funnel_action !== undefined) {
        if (isSystemActor || Object.keys(funnelRequest).some(key=>!['funnel_action','launch_id'].includes(key)) || !['dispatch','test'].includes(funnelRequest.funnel_action) || !/^[0-9a-f-]{36}$/i.test(funnelRequest.launch_id || '')) {
          return new Response(JSON.stringify({error:'funnel_request_invalid'}),{status:400,headers:{...corsHeaders,'Content-Type':'application/json'}});
        }
        const {data:launch,error:launchError}=await supabase.from('telegram_funnel_launches').select('id,status,test_profile_id,created_by').eq('id',funnelRequest.launch_id).maybeSingle();
        if(launchError || !launch || launch.status!=='active')return new Response(JSON.stringify({error:'funnel_launch_unavailable'}),{status:409,headers:{...corsHeaders,'Content-Type':'application/json'}});
        if((funnelRequest.funnel_action==='test')!==Boolean(launch.test_profile_id))return new Response(JSON.stringify({error:'funnel_launch_mode_mismatch'}),{status:409,headers:{...corsHeaders,'Content-Type':'application/json'}});
        if(funnelRequest.funnel_action==='test'){
          const own=await supabase.from('profiles').select('id').eq('user_id',user!.id).maybeSingle();
          if(launch.created_by!==user!.id || own.error || !own.data || launch.test_profile_id!==own.data.id)return new Response(JSON.stringify({error:'funnel_self_only'}),{status:403,headers:{...corsHeaders,'Content-Type':'application/json'}});
        }
        const {error:prepareError}=await supabase.rpc('telegram_funnel_prepare_audience',{p_launch:launch.id});
        if(prepareError)return new Response(JSON.stringify({error:'funnel_launch_not_prepared'}),{status:409,headers:{...corsHeaders,'Content-Type':'application/json'}});
        const result=await drainFunnelQueue(supabase,{supabaseUrl:Deno.env.get('SUPABASE_URL')!},launch.id);
        return new Response(JSON.stringify({success:true,...result}),{headers:{...corsHeaders,'Content-Type':'application/json'}});
      }
    }

    // Parse request - support both JSON and FormData
    let message = '';
    let includeButton = false;
    let buttonText = '';
    let buttonUrl = '';
    let additionalButton: TelegramUrlButton | null = null;
    let filters: BroadcastFilters = {};
    let mediaType: string | null = null;
    let mediaBuffer: ArrayBuffer | null = null;
    let mediaFileName: string | null = null;
    let productContextId: string | null = null;
    let templateType: string | null = null;
    let liveEventId: string | null = null;
    let isDryRun = false;
    let isTestSelf = false;
    let allowFullAudience = false;
    let confirmFullAudienceText: string | null = null;
    let analyticsCampaignIdInput: string | null = null;
    let analyticsCampaignName: string | null = null;
    let analyticsTemplateId: string | null = null;
    let analyticsRunId: string | null = null;
    let analyticsSendMode: string | null = null;
    let questionnaireProtectedUrls: string[] = [];

    const contentType = req.headers.get('content-type') || '';
    
    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      message = formData.get('message') as string || '';
      includeButton = formData.get('include_button') === 'true';
      buttonText = formData.get('button_text') as string || '';
      buttonUrl = formData.get('button_url') as string || '';
      const additionalButtonJson = formData.get('additional_button');
      additionalButton = parseAdditionalTelegramButton(additionalButtonJson ? JSON.parse(String(additionalButtonJson)) : null);
      
      const filtersStr = formData.get('filters') as string;
      if (filtersStr) {
        filters = JSON.parse(filtersStr);
      }
      
      const rawPcid = formData.get('product_context_id') as string;
      productContextId = (rawPcid && rawPcid !== 'all') ? rawPcid : null;
      
      mediaType = formData.get('media_type') as string || null;
      const mediaFile = formData.get('media') as File | null;
      
      if (mediaFile) {
        mediaBuffer = await mediaFile.arrayBuffer();
        mediaFileName = mediaFile.name;
      }

      templateType = formData.get('template_type') as string || null;
      liveEventId = formData.get('live_event_id') as string || null;

      isDryRun = formData.get('dry_run') === 'true';
      isTestSelf = formData.get('test_self') === 'true';
      allowFullAudience = formData.get('allow_full_audience') === 'true';
      const cfat = formData.get('confirm_full_audience_text');
      confirmFullAudienceText = typeof cfat === 'string' ? cfat : null;
      analyticsCampaignIdInput = formData.get('analytics_campaign_id') as string || null;
      analyticsCampaignName = formData.get('analytics_campaign_name') as string || null;
      analyticsTemplateId = formData.get('analytics_template_id') as string || null;
      analyticsRunId = formData.get('analytics_run_id') as string || null;
      analyticsSendMode = formData.get('analytics_send_mode') as string || null;
    } else {
      const body = await req.json();
      message = body.message || '';
      includeButton = body.include_button || false;
      buttonText = body.button_text || '';
      buttonUrl = body.button_url || '';
      additionalButton = parseAdditionalTelegramButton(body.additional_button);
      filters = body.filters || {};
      const rawPcid = body.product_context_id;
      productContextId = (rawPcid && rawPcid !== 'all') ? rawPcid : null;
      templateType = body.template_type || null;
      liveEventId = body.live_event_id || null;
      isDryRun = body.dry_run === true;
      isTestSelf = body.test_self === true;
      allowFullAudience = body.allow_full_audience === true;
      confirmFullAudienceText = typeof body.confirm_full_audience_text === 'string' ? body.confirm_full_audience_text : null;
      analyticsCampaignIdInput = typeof body.analytics_campaign_id === 'string' ? body.analytics_campaign_id : null;
      analyticsCampaignName = typeof body.analytics_campaign_name === 'string' ? body.analytics_campaign_name : null;
      analyticsTemplateId = typeof body.analytics_template_id === 'string' ? body.analytics_template_id : null;
      analyticsRunId = typeof body.analytics_run_id === 'string' ? body.analytics_run_id : null;
      analyticsSendMode = typeof body.analytics_send_mode === 'string' ? body.analytics_send_mode : null;
      questionnaireProtectedUrls = questionnaireProtectedUrlsForRequest(body.questionnaire_protected_urls, {
        systemActor: isSystemActor, sendMode: analyticsSendMode, recipientCount: filters.direct_user_ids?.length || 0,
      });

      // ===== add-only: support media_url (signed/public URL or storage path) =====
      // Used by scheduled/recurring dispatcher (process-scheduled-broadcasts)
      // which stores media in Storage and passes a URL instead of binary.
      if (body.media_url || body.media_storage_path) {
        try {
          mediaType = body.media_type || null;
          mediaFileName = body.media_file_name || 'media';

          let downloadUrl: string | null = body.media_url || null;

          // If only storage_path provided, sign it via service role
          if (!downloadUrl && body.media_storage_path) {
            const sbUrl = Deno.env.get('SUPABASE_URL')!;
            const sbKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
            const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2.45.0');
            const admin = createClient(sbUrl, sbKey);
            const path: string = body.media_storage_path;
            // Expect path like "telegram-media/<file>" or "<bucket>/<file>"
            const slash = path.indexOf('/');
            const bucket = slash > 0 ? path.slice(0, slash) : 'telegram-media';
            const key = slash > 0 ? path.slice(slash + 1) : path;
            const { data: signed, error: signErr } = await admin.storage
              .from(bucket)
              .createSignedUrl(key, 3600);
            if (signErr) throw signErr;
            downloadUrl = signed?.signedUrl || null;
          }

          if (downloadUrl) {
            const resp = await fetch(downloadUrl);
            if (!resp.ok) {
              throw new Error(`Failed to download media: HTTP ${resp.status}`);
            }
            mediaBuffer = await resp.arrayBuffer();
          }
        } catch (e) {
          console.error('[telegram-mass-broadcast] media_url download failed:', e);
          return new Response(
            JSON.stringify({ error: `Не удалось загрузить медиафайл: ${(e as Error).message}` }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }
    }

    const isWebinarInvite = templateType === 'webinar_invite' && !!liveEventId;

    if (!message && !mediaBuffer) {
      return new Response(
        JSON.stringify({ error: 'Добавьте текст или медиафайл' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // ===== PATCH-GUARD (user-path only): empty filters / short message / full-audience override =====
    if (!isSystemActor) {
      const guard = evaluateBroadcastGuards({
        filters,
        messageText: message,
        isDryRun,
        isTestSelf,
        allowFullAudience,
        confirmFullAudienceText,
      });
      if (guard.blocked) {
        await auditBlockedAttempt({
          supabase,
          channel: 'telegram',
          actorUserId: user?.id ?? null,
          isSystemActor: false,
          reason: guard.reason,
          filters,
          messageText: message,
          extraMeta: {
            template_type: templateType,
            has_media: !!mediaBuffer,
            dry_run: isDryRun,
            test_self: isTestSelf,
            ...guard.meta,
          },
        });
        return new Response(
          JSON.stringify({
            error: guard.reason,
            message: guard.message,
            dry_run: isDryRun,
          }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    const hasEmailActivity = Object.prototype.hasOwnProperty.call(filters || {}, 'email_activity');
    await assertBroadcastEmailActivityReady(supabase, filters || {});
    const hasFunnelSegment = Object.prototype.hasOwnProperty.call(filters || {}, 'funnel_segment');
    // Never let an invalid segment fall through to a full-base or legacy path.
    if (hasFunnelSegment) parseTelegramFunnelSegment((filters as any).funnel_segment);
    const hasIncludeArr = Array.isArray((filters as any)?.include);
    const hasExcludeArr = Array.isArray((filters as any)?.exclude);
    const hasClubIdsArr = Array.isArray((filters as any)?.club_ids);
    const hasNewSchemaShape = hasEmailActivity || hasFunnelSegment || hasIncludeArr || hasExcludeArr || hasClubIdsArr;
    const hasConditionAudience = Boolean((filters as any)?.education)
      || (isSystemActor
        && Array.isArray((filters as any)?.direct_user_ids)
        && (filters as any).direct_user_ids.length > 0);
    const newSchemaHasContent = hasEmailActivity || hasFunnelSegment ||
      (hasIncludeArr && ((filters as any).include as unknown[]).length > 0) ||
      (hasExcludeArr && ((filters as any).exclude as unknown[]).length > 0) ||
      (hasClubIdsArr && ((filters as any).club_ids as unknown[]).length > 0);

    // Rule 1: targeted broadcast (product_context_id given) MUST have audience filters.
    if (productContextId && !newSchemaHasContent) {
      console.error('[telegram-broadcast] GUARD: product_context_id without audience filters', {
        productContextId, hasNewSchemaShape, newSchemaHasContent,
      });
      return new Response(
        JSON.stringify({
          error: 'missing_audience_filters',
          message: 'product_context_id requires non-empty filters.include/exclude/club_ids to prevent catastrophic full-scan',
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Rule 2: new-schema shape present but all empty => caller forgot to fill targeting.
    // Exception: explicit full-audience broadcast (allowFullAudience=true) intentionally targets the whole base.
    if (hasNewSchemaShape && !newSchemaHasContent && !allowFullAudience && !hasConditionAudience) {
      console.error('[telegram-broadcast] GUARD: new-schema filters present but all empty');
      return new Response(
        JSON.stringify({
          error: 'missing_audience_filters',
          message: 'filters.include/exclude/club_ids present but all empty — refusing to broadcast to entire base',
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Rule 3: accept the canonical RPC's product rules or exact UUID snapshots.
    if (hasIncludeArr || hasExcludeArr) {
      const allRules: any[] = [
        ...(((filters as any)?.include as any[]) || []),
        ...(((filters as any)?.exclude as any[]) || []),
      ];
      if (allRules.some((rule) => !isValidAudienceRule(rule))) {
        console.error('[telegram-broadcast] GUARD: invalid audience rule');
        return new Response(
          JSON.stringify({
            error: 'invalid_audience_rule',
            message: 'Each include/exclude rule must be a UUID or contain product_id or non-empty tariff_ids[]',
          }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }
    // ===== END PATCH-C =====

    console.log('Starting mass broadcast...', {
      includeRules: filters.include?.length || 0,
      excludeRules: filters.exclude?.length || 0,
      hasMedia: !!mediaBuffer, mediaType, productContextId,
    });

    // Resolve audience via canonical RPC (supports include/exclude/clubs/channel)
    const useNewSchema = hasEmailActivity || hasFunnelSegment || Array.isArray(filters.include) || Array.isArray(filters.exclude) || Array.isArray(filters.club_ids);

    let allowedUserIds: Set<string> | null = null;

    if (useNewSchema) {
      const rpcFilters = {
        ...(hasFunnelSegment ? { funnel_segment: (filters as any).funnel_segment } : {}),
        ...(hasEmailActivity ? { email_activity: (filters as any).email_activity } : {}),
        include: filters.include || [],
        exclude: filters.exclude || [],
        club_ids: filters.club_ids || [],
        club_membership: filters.club_membership || 'any',
        channel: 'telegram',
      };
      // Authorization has already been checked above. Use the service-only
      // wrapper so the obsolete entitlements.manage gate inside the legacy
      // resolver cannot reject valid contact-center managers.
      if (hasFunnelSegment || hasEmailActivity) {
        allowedUserIds = new Set<string>();
        for (let offset = 0; ; offset += 200) {
          const { data, error } = await supabase.rpc('resolve_broadcast_audience_user_ids_system', { _filters: rpcFilters }).order('user_id').range(offset, offset + 199);
          if (error) throw new Error('segment_audience_unavailable');
          for (const row of data || []) if (row.has_telegram) allowedUserIds.add(row.user_id);
          if ((data || []).length < 200) break;
        }
      } else {
      const r = await supabase.rpc('resolve_broadcast_audience_user_ids_system', { _filters: rpcFilters });
      const audience = (r.data as Array<{ user_id: string; has_telegram: boolean; has_email: boolean }> | null) ?? null;
      const rpcErrMsg = r.error ? r.error.message : null;
      if (rpcErrMsg) {
        console.error('[broadcast] resolve_broadcast_audience_user_ids failed:', rpcErrMsg);
        return new Response(
          JSON.stringify({ error: `Не удалось рассчитать аудиторию: ${rpcErrMsg}` }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      allowedUserIds = new Set((audience || []).filter((r: { has_telegram: boolean }) => r.has_telegram).map((r: { user_id: string }) => r.user_id));
      }
    }

    // Build user query (include telegram_link_bot_id for per-bot segmentation)
    let allProfiles: any[] | null;
    if (hasFunnelSegment || hasEmailActivity) {
      allProfiles = [];
      const ids = [...(allowedUserIds || [])];
      for (let offset = 0; offset < ids.length; offset += 200) {
        const { data, error } = await supabase.from('profiles')
          .select('id, user_id, telegram_user_id, telegram_link_bot_id, full_name, first_name, last_name, email, phone, telegram_username')
          .in('user_id', ids.slice(offset, offset + 200)).not('telegram_user_id', 'is', null);
        if (error) throw new Error('segment_profiles_unavailable');
        allProfiles.push(...(data || []));
      }
    } else {
    const { data } = await supabase
      .from('profiles')
      .select('id, user_id, telegram_user_id, telegram_link_bot_id, full_name, first_name, last_name, email, phone, telegram_username')
      .not('telegram_user_id', 'is', null)
      .limit(10000);

      allProfiles = data;
    }

    if (!allProfiles?.length) {
      return new Response(
        JSON.stringify({ error: 'В выбранной аудитории нет получателей с Telegram', sent: 0, failed: 0 }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    let profiles = allProfiles;

    const directUserIds = isSystemActor && Array.isArray(filters.direct_user_ids)
      ? new Set(filters.direct_user_ids.filter(Boolean))
      : null;
    if (directUserIds) {
      profiles = profiles.filter((profile) => directUserIds.has(profile.user_id));
    }

    if (useNewSchema && allowedUserIds) {
      profiles = profiles.filter(p => allowedUserIds!.has(p.user_id));
    } else {
      // ===== Legacy filter path (kept for backward compat) =====
      if (filters.hasActiveSubscription) {
        const { data: activeSubs } = await supabase
          .from('subscriptions_v2')
          .select('user_id')
          .eq('status', 'active');
        const activeUserIds = new Set(activeSubs?.map(s => s.user_id) || []);
        profiles = profiles.filter(p => activeUserIds.has(p.user_id));
      }

      const effectiveProductIds = filters.productIds?.length ? filters.productIds : (filters.productId ? [filters.productId] : []);
      const effectiveTariffIds = filters.tariffIds?.length ? filters.tariffIds : (filters.tariffId ? [filters.tariffId] : []);

      if (effectiveProductIds.length > 0) {
        let subQuery = supabase
          .from('subscriptions_v2')
          .select('user_id')
          .in('product_id', effectiveProductIds)
          .eq('status', 'active');
        if (effectiveTariffIds.length > 0) {
          subQuery = subQuery.in('tariff_id', effectiveTariffIds);
        }
        const { data: productSubs } = await subQuery;
        const productUserIds = new Set(productSubs?.map(s => s.user_id) || []);
        profiles = profiles.filter(p => productUserIds.has(p.user_id));
      }

      if (filters.clubId) {
        const { data: clubAccess } = await supabase
          .from('telegram_access')
          .select('user_id')
          .eq('club_id', filters.clubId)
          .or('active_until.is.null,active_until.gt.now()');
        const clubUserIds = new Set(clubAccess?.map(a => a.user_id) || []);
        profiles = profiles.filter(p => clubUserIds.has(p.user_id));
      }
    }

    if (filters.education) {
      const educationUserIds = await filterUsersByEducationCondition(
        supabase,
        profiles.map((profile) => profile.user_id),
        filters.education,
      );
      profiles = profiles.filter((profile) => educationUserIds.has(profile.user_id));
    }

    if (filters.webinar_registration !== undefined) {
      const eligible = await filterUsersByWebinarRegistration(supabase, profiles.map(profile => profile.user_id), filters.webinar_registration);
      profiles = profiles.filter(profile => eligible.has(profile.user_id));
    }

    // Preserve legacy copies, but never extend a canonical/exact audience.
    const appendAdministrators = shouldAppendAdministrators(
      useNewSchema, directUserIds !== null, filters.education, filters.webinar_registration,
    );
    const { data: adminRoles } = appendAdministrators ? await supabase
      .from('user_roles')
      .select('user_id')
      .eq('role', 'admin') : { data: [] };
    
    const adminUserIds = new Set(adminRoles?.map(r => r.user_id) || []);
    
    const { data: adminProfiles } = appendAdministrators && adminUserIds.size > 0 ? await supabase
      .from('profiles')
      .select('id, user_id, telegram_user_id, telegram_link_bot_id, full_name, first_name, last_name, email, phone, telegram_username')
      .not('telegram_user_id', 'is', null)
      .in('user_id', [...adminUserIds]) : { data: [] };
    
    const existingUserIds = new Set(profiles.map(p => p.user_id));
    for (const adminProfile of (adminProfiles || [])) {
      if (!existingUserIds.has(adminProfile.user_id)) {
        profiles.push(adminProfile);
        existingUserIds.add(adminProfile.user_id);
      }
    }

    if (profiles.length === 0) {
      return new Response(
        JSON.stringify({
          success: true,
          sent: 0,
          failed: 0,
          skipped: true,
          reason: 'В выбранной аудитории нет получателей с доступным Telegram',
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    console.log(`Found ${profiles.length} matching profiles`, { appendAdministrators });

    // ===== Resolve target bots (respect filters.bot_ids) =====
    // Load all active bots (we'll filter below)
    const { data: allActiveBots, error: botsError } = await supabase
      .from('telegram_bots')
      .select('id, bot_username, bot_token_encrypted, is_primary, created_at')
      .eq('status', 'active')
      .order('created_at', { ascending: true });

    if (botsError || !allActiveBots?.length) {
      console.error('No active bot found', botsError);
      return new Response(
        JSON.stringify({ error: 'Не найден активный Telegram-бот' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Determine primary bot: prefer is_primary, fallback to first by created_at
    const primaryBot = allActiveBots.find((b) => b.is_primary) || allActiveBots[0];
    const primaryBotId: string = primaryBot.id;

    // Selected bots: bot_ids non-empty -> use those; empty -> primary only
    const selectedBotIds: string[] = (filters.bot_ids && filters.bot_ids.length > 0)
      ? filters.bot_ids
      : [primaryBotId];

    const targetBots = allActiveBots.filter((b) => selectedBotIds.includes(b.id));
    if (targetBots.length === 0) {
      return new Response(
        JSON.stringify({ error: 'Один или несколько выбранных ботов неактивны', selected_bot_ids: selectedBotIds }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const includesPrimary = targetBots.some((b) => b.id === primaryBotId);
    console.log('[broadcast] bot routing', {
      primary_bot_id: primaryBotId,
      selected_bot_ids: selectedBotIds,
      target_bots: targetBots.map((b) => ({ id: b.id, username: b.bot_username })),
      includes_primary: includesPrimary,
    });

    const appUrl = buttonUrl || Deno.env.get('APP_URL') || 'https://app.example.com';


    // Per-bot statistics
    interface PerBotStat {
      bot_id: string;
      bot_username: string;
      total_candidates: number;
      sent: number;
      failed: number;
      skipped_duplicate: number;
    }
    const perBotStats: Record<string, PerBotStat> = {};
    for (const b of targetBots) {
      perBotStats[b.id] = {
        bot_id: b.id,
        bot_username: b.bot_username,
        total_candidates: 0,
        sent: 0,
        failed: 0,
        skipped_duplicate: 0,
      };
    }

    let totalSent = 0;
    let totalFailed = 0;
    let totalSkippedNoMatchingBot = 0;
    let totalSkippedDuplicate = 0;

    // Dedup: one user_id receives the message at most once per broadcast
    const sentToUserIds = new Set<string>();

    const messageLogBatch: Array<{
      id: string;
      user_id: string;
      telegram_user_id: number;
      bot_id: string | null;
      direction: string;
      message_text: string;
      message_id: number | null;
      sent_by_admin: string | null;
      status: string;
      meta: Record<string, unknown>;
    }> = [];

    // For webinar_invite, determine origin for personal links
    const appOrigin = Deno.env.get('APP_URL') || Deno.env.get('SUPABASE_URL')?.replace('.supabase.co', '') || 'https://gorbova.lovable.app';

    // Extract token usage from original template (before substitution)
    const tokensInfo = extractUsedTokens(message);
    const cfFieldIds = extractCustomFieldTokenIds(message);
    // Single `now` for the entire broadcast
    const broadcastNow = new Date();

    // Resolve cf tokens once (same product for all recipients)
    let cfTokensIgnored = false;
    let messageAfterCf = message;
    if (cfFieldIds.length > 0) {
      const cfResult = await resolveCustomFieldTokens(message, productContextId, supabase);
      messageAfterCf = cfResult.text;
      cfTokensIgnored = cfResult.cfTokensIgnored;
    }

    // Helper: generate personal invite token via live-token-validate
    async function createInviteToken(userId: string, eventId: string): Promise<{ token: string; link_id: string } | null> {
      try {
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
        const response = await fetch(`${supabaseUrl}/functions/v1/live-token-validate`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!}`,
            'apikey': Deno.env.get('SUPABASE_ANON_KEY')!,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'create',
            live_event_id: eventId,
            user_id: userId,
            sent_via: 'telegram',
          }),
        });
        const data = await response.json();
        if (data.status === 'ok') {
          return { token: data.token, link_id: data.link_id };
        }
        console.error(`[broadcast] Token create failed for user ${userId}:`, data);
        return null;
      } catch (e) {
        console.error(`[broadcast] Token create error for user ${userId}:`, e);
        return null;
      }
    }

    // ===== Audience segmentation by telegram_link_bot_id =====
    // Map: bot_id -> profiles[] that should receive via THIS bot
    const profilesByBot: Record<string, typeof profiles> = {};
    for (const b of targetBots) profilesByBot[b.id] = [];
    const unroutedProfiles: typeof profiles = [];

    // Secondary SoT: telegram_messages.bot_id — реальные взаимодействия пользователя с ботом.
    // Profile считается «подписчиком» бота, если: telegram_link_bot_id = bot.id ИЛИ есть
    // хотя бы одно сообщение в telegram_messages между этим юзером и этим ботом.
    const candidateUserIds = profiles.map((p) => p.user_id);
    const interactionsByUser = new Map<string, Set<string>>();
    if (candidateUserIds.length > 0) {
      const { data: interactions } = await supabase
        .from('telegram_messages')
        .select('user_id, bot_id')
        .in('user_id', candidateUserIds)
        .in('bot_id', selectedBotIds);
      for (const row of (interactions || []) as Array<{ user_id: string; bot_id: string }>) {
        if (!row.user_id || !row.bot_id) continue;
        let s = interactionsByUser.get(row.user_id);
        if (!s) { s = new Set(); interactionsByUser.set(row.user_id, s); }
        s.add(row.bot_id);
      }
    }

    const segmentReachability = hasFunnelSegment
      ? await resolveBroadcastFunnelReachability(supabase, filters.funnel_segment, selectedBotIds) : null;

    for (const p of profiles) {
      if (segmentReachability) {
        const eligibleBots = selectedBotIds.filter(id => segmentReachability.profileIdsByBot.get(id)?.has(p.id));
        const route = eligibleBots.includes(p.telegram_link_bot_id) ? p.telegram_link_bot_id : eligibleBots[0];
        if (route) profilesByBot[route].push(p);
        else { totalSkippedNoMatchingBot++; unroutedProfiles.push(p); }
        continue;
      }
      const linkBotId = p.telegram_link_bot_id as string | null;
      const interactedBots = interactionsByUser.get(p.user_id) || new Set<string>();

      // 1) Приоритет: link_bot_id, если он среди выбранных
      if (linkBotId && selectedBotIds.includes(linkBotId)) {
        profilesByBot[linkBotId].push(p);
        continue;
      }
      // 2) Иначе — если есть взаимодействия с одним из выбранных ботов,
      //    маршрутизируем через первый из выбранных ботов, с которым была переписка
      //    (в порядке selectedBotIds, чтобы поведение было детерминированным).
      const matchedByInteraction = selectedBotIds.find((bid) => interactedBots.has(bid));
      if (matchedByInteraction) {
        profilesByBot[matchedByInteraction].push(p);
        continue;
      }
      // 3) Fallback: NULL link и не было переписки → только primary (если он выбран)
      if (!linkBotId && includesPrimary) {
        profilesByBot[primaryBotId].push(p);
        continue;
      }
      // 4) Иначе — пропускаем
      totalSkippedNoMatchingBot++;
      unroutedProfiles.push(p);
    }

    for (const b of targetBots) {
      perBotStats[b.id].total_candidates = profilesByBot[b.id].length;
    }

    console.log('[broadcast] segmentation', {
      per_bot_candidates: Object.fromEntries(targetBots.map((b) => [b.bot_username, profilesByBot[b.id].length])),
      skipped_no_matching_bot: totalSkippedNoMatchingBot,
    });

    // The delivery journal is prepared before the first Telegram API call.
    // This guarantees that a partial provider outage cannot create an
    // untracked broadcast. Skipped recipients are recorded explicitly too.
    const campaignId = analyticsCampaignIdInput
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(analyticsCampaignIdInput)
      ? analyticsCampaignIdInput
      : crypto.randomUUID();
    const analyticsContext = await ensureBroadcastAnalyticsContext(supabase, {
      campaignId,
      channel: 'telegram',
      name: analyticsCampaignName?.trim() || message.slice(0, 80).trim() || 'Telegram-рассылка',
      source: analyticsSendMode === 'event'
        ? 'automation'
        : isSystemActor ? 'scheduled_dispatcher' : 'contact_center',
      sendMode: analyticsSendMode === 'scheduled' || analyticsSendMode === 'recurring' || analyticsSendMode === 'event'
        ? analyticsSendMode
        : isTestSelf ? 'test' : 'manual',
      templateId: analyticsTemplateId,
      runId: analyticsRunId,
      createdBy: isSystemActor ? null : user?.id ?? null,
      audienceFilters: filters as unknown as Record<string, unknown>,
      audienceSnapshot: {
        telegram_count: profiles.length,
        routed_count: profiles.length - unroutedProfiles.length,
        skipped_no_matching_bot: unroutedProfiles.length,
      },
      contentSnapshot: {
        has_text: Boolean(message),
        message_preview: message.replace(/\s+/g, ' ').trim().slice(0, 500),
        has_media: Boolean(mediaBuffer),
        media_type: mediaType,
        include_button: includeButton,
        additional_button: includeButton && !isWebinarInvite ? additionalButton : null,
      },
    });

    const routedRecipients = targetBots.flatMap((bot) =>
      profilesByBot[bot.id].map((profile) => ({ profile, botId: bot.id }))
    );
    const analyticsDeliveries = await prepareAnalyticsDeliveries(
      supabase,
      analyticsContext,
      [
        ...routedRecipients.map(({ profile, botId }) => ({
          profileId: profile.id,
          userId: profile.user_id,
          recipientKey: `profile:${profile.id}:bot:${botId}`,
          botId,
          provider: 'telegram_bot_api',
        })),
        ...unroutedProfiles.map((profile) => ({
          profileId: profile.id,
          userId: profile.user_id,
          recipientKey: `profile:${profile.id}:unrouted`,
          provider: 'telegram_bot_api',
          metadata: { routing: 'no_matching_bot' },
        })),
      ],
    );
    const primaryLinks = extractTelegramLinks(messageAfterCf, includeButton && !isWebinarInvite ? appUrl : null);
    const additionalLinks = includeButton && !isWebinarInvite && additionalButton
      ? extractTelegramLinks('', additionalButton.url).map(link => ({ ...link, label: additionalButton.text })) : [];
    const analyticsLinks = await ensureAnalyticsLinks(
      supabase,
      analyticsContext,
      [...new Map([...primaryLinks, ...additionalLinks].map(link => [link.originalUrl, link])).values()],
    );
    const analyticsTracking = await prepareAnalyticsTracking(
      supabase,
      analyticsDeliveries,
      analyticsLinks,
      false,
    );
    const deliveryByRecipientKey = new Map(
      analyticsDeliveries.map((delivery) => [delivery.recipientKey, delivery]),
    );
    const analyticsOutcomes: AnalyticsOutcome[] = unroutedProfiles.flatMap((profile) => {
      const delivery = deliveryByRecipientKey.get(`profile:${profile.id}:unrouted`);
      return delivery ? [{
        id: delivery.id,
        status: 'skipped' as const,
        provider: 'telegram_bot_api',
        error_code: 'no_matching_bot',
        error_message: 'Нет подходящего Telegram-бота для получателя',
      }] : [];
    });

    async function flushMessageLogs() {
      if (messageLogBatch.length === 0) return;
      const rows = messageLogBatch.splice(0, messageLogBatch.length);
      const { error } = await supabase.from('telegram_messages').insert(rows);
      if (!error) return;

      // Telegram may already have accepted the messages, so a secondary CRM
      // journal failure must not erase the analytics outcome. Keep the
      // delivery, but detach the unavailable FK and expose a warning in its
      // metadata for the audit trail.
      console.error('[telegram-broadcast] telegram_messages insert failed:', error.message);
      const missingMessageIds = new Set(rows.map((row) => row.id));
      for (const outcome of analyticsOutcomes) {
        if (outcome.telegram_message_id && missingMessageIds.has(outcome.telegram_message_id)) {
          outcome.telegram_message_id = null;
          outcome.metadata = {
            ...(outcome.metadata || {}),
            journal_warning: 'telegram_message_insert_failed',
          };
        }
      }
    }

    async function flushAnalyticsOutcomes() {
      if (analyticsOutcomes.length === 0) return;
      const batch = analyticsOutcomes.splice(0, analyticsOutcomes.length);
      await applyAnalyticsOutcomes(supabase, batch);
    }

    // ===== Outer loop: bots; inner loop: profiles =====
    for (const bot of targetBots) {
      const botToken = bot.bot_token_encrypted;
      const botId = bot.id;
      const botProfiles = profilesByBot[botId];

      for (const profile of botProfiles) {
        const analyticsDelivery = deliveryByRecipientKey.get(`profile:${profile.id}:bot:${botId}`);
        if (!analyticsDelivery) {
          throw new Error(`analytics_delivery_missing:${profile.id}:${botId}`);
        }
        const tracking = preserveQuestionnaireUrls(analyticsTracking.get(analyticsDelivery.id) ?? { clickTokens: new Map() }, questionnaireProtectedUrls);
        // Dedup guard
        if (sentToUserIds.has(profile.user_id)) {
          perBotStats[botId].skipped_duplicate++;
          totalSkippedDuplicate++;
          analyticsOutcomes.push({
            id: analyticsDelivery.id,
            status: 'skipped',
            provider: 'telegram_bot_api',
            error_code: 'duplicate_recipient',
            error_message: 'Получатель уже обработан в этой рассылке',
          });
          continue;
        }

        const afterContact = resolveContactTokens(messageAfterCf, profile);
        const personalizedMessage = resolveSystemTokens(afterContact, broadcastNow);
        try {
          let keyboard = includeButton && !isWebinarInvite ? telegramUrlKeyboard(
            [{ text: buttonText || 'Открыть платформу', url: appUrl }, ...(additionalButton ? [additionalButton] : [])],
            url => trackedTelegramButtonUrl(url, tracking) || url,
          ) : undefined;
          let inviteLinkId: string | null = null;

          if (isWebinarInvite && liveEventId) {
            const tokenResult = await createInviteToken(profile.user_id, liveEventId);
            if (tokenResult) {
              const personalUrl = `${appOrigin}/live-access/${tokenResult.token}`;
              inviteLinkId = tokenResult.link_id;
              keyboard = {
                inline_keyboard: [[
                  { text: buttonText || 'Смотреть эфир', url: personalUrl }
                ]]
              };
            } else {
              perBotStats[botId].failed++;
              totalFailed++;
              console.error(`[broadcast] Skipping ${profile.user_id}: token generation failed`);
              analyticsOutcomes.push({
                id: analyticsDelivery.id,
                status: 'failed',
                provider: 'telegram_bot_api',
                error_code: 'invite_token_failed',
                error_message: 'Не удалось создать персональную ссылку на эфир',
              });
              continue;
            }
          }

          const trackedMessage = instrumentTelegramText(personalizedMessage, tracking);

          let result;

          if (mediaBuffer && mediaType && mediaFileName) {
            let method: string;
            let mediaField: string;

            switch (mediaType) {
              case 'photo': method = 'sendPhoto'; mediaField = 'photo'; break;
              case 'animation': method = 'sendAnimation'; mediaField = 'animation'; break;
              case 'video': method = 'sendVideo'; mediaField = 'video'; break;
              case 'audio': method = 'sendAudio'; mediaField = 'audio'; break;
              case 'video_note': method = 'sendVideoNote'; mediaField = 'video_note'; break;
              default: method = 'sendDocument'; mediaField = 'document';
            }

            const shouldSplit = Boolean(
              trackedMessage && (mediaType === 'video_note' || trackedMessage.length > 1024)
            );

            result = await telegramUploadMedia(
              botToken,
              method,
              profile.telegram_user_id,
              mediaField,
              mediaBuffer,
              mediaFileName,
              shouldSplit ? undefined : trackedMessage || undefined,
              shouldSplit ? undefined : keyboard
            );
            if (result.ok && shouldSplit) {
              result = await telegramRequest(botToken, 'sendMessage', {
                chat_id: profile.telegram_user_id,
                text: trackedMessage,
                parse_mode: 'Markdown',
                reply_markup: keyboard,
              });
            }
          } else {
            result = await telegramRequest(botToken, 'sendMessage', {
              chat_id: profile.telegram_user_id,
              text: trackedMessage,
              parse_mode: 'Markdown',
              reply_markup: keyboard,
            });
          }

          if (result.ok) {
            perBotStats[botId].sent++;
            totalSent++;
            sentToUserIds.add(profile.user_id);
            const telegramMsgId = result.result?.message_id || null;
            const internalMessageId = crypto.randomUUID();
            const msgMeta: Record<string, unknown> = {
              broadcast: true,
              reply_markup: keyboard || null,
              bot_username: bot.bot_username,
              analytics_campaign_id: analyticsContext.campaignId,
              analytics_delivery_id: analyticsDelivery.id,
            };
            if (inviteLinkId) {
              msgMeta.link_id = inviteLinkId;
              msgMeta.live_event_id = liveEventId;
              await supabase.from('live_access_links')
                .update({ status: 'sent', sent_at: new Date().toISOString() })
                .eq('id', inviteLinkId)
                .eq('status', 'created');
              await supabase.from('audit_logs').insert({
                action: 'live_link_sent',
                actor_type: 'system',
                actor_label: 'telegram-mass-broadcast',
                meta: { link_id: inviteLinkId, sent_via: 'telegram', user_id: profile.user_id, template_id: null },
              });
            }
            messageLogBatch.push({
              id: internalMessageId,
              user_id: profile.user_id,
              telegram_user_id: profile.telegram_user_id,
              bot_id: botId,
              direction: 'outgoing',
              message_text: personalizedMessage,
              message_id: telegramMsgId,
              sent_by_admin: user?.id ?? null,
              status: 'sent',
              meta: msgMeta,
            });
            analyticsOutcomes.push({
              id: analyticsDelivery.id,
              status: 'accepted',
              provider: 'telegram_bot_api',
              provider_message_id: telegramMsgId === null ? null : String(telegramMsgId),
              telegram_message_id: internalMessageId,
            });
            if (messageLogBatch.length >= 50) {
              await flushMessageLogs();
            }
          } else {
            perBotStats[botId].failed++;
            totalFailed++;
            console.error(`Failed to send to ${profile.user_id} via ${bot.bot_username}:`, result.description);
            analyticsOutcomes.push({
              id: analyticsDelivery.id,
              status: 'failed',
              provider: 'telegram_bot_api',
              error_code: result.error_code ? String(result.error_code) : 'telegram_api_error',
              error_message: result.description || 'Telegram API отклонил сообщение',
            });
          }

          await new Promise((resolve) => setTimeout(resolve, 50));
        } catch (error) {
          perBotStats[botId].failed++;
          totalFailed++;
          console.error(`Error sending to ${profile.user_id} via ${bot.bot_username}:`, error);
          analyticsOutcomes.push({
            id: analyticsDelivery.id,
            status: 'failed',
            provider: 'telegram_bot_api',
            error_code: 'telegram_request_failed',
            error_message: error instanceof Error ? error.message : 'Ошибка отправки в Telegram',
          });
        }

        if (analyticsOutcomes.length >= 100) {
          await flushMessageLogs();
          await flushAnalyticsOutcomes();
        }
      }
    }

    // Flush remaining message logs
    await flushMessageLogs();

    await flushAnalyticsOutcomes();

    const perBotArr = Object.values(perBotStats);
    const totalSkipped = totalSkippedNoMatchingBot + totalSkippedDuplicate;

    // Log the broadcast action
    await supabase.from('telegram_logs').insert({
      action: 'MASS_NOTIFICATION',
      target: `${totalSent}/${totalSent + totalFailed} users`,
      status: totalFailed === 0 ? 'ok' : 'partial',
      message_text: message || null,
      meta: {
        total_users: totalSent + totalFailed,
        sent: totalSent,
        failed: totalFailed,
        skipped_no_matching_bot: totalSkippedNoMatchingBot,
        skipped_duplicate: totalSkippedDuplicate,
        has_media: !!mediaBuffer,
        media_type: mediaType,
        filters,
        per_bot: perBotArr,
        primary_bot_id: primaryBotId,
        selected_bot_ids: selectedBotIds,
        analytics_campaign_id: analyticsContext.campaignId,
        analytics_run_id: analyticsContext.runId,
      },
    });

    // Log to audit_logs
    await supabase.from('audit_logs').insert({
      actor_user_id: isSystemActor ? null : user!.id,
      action: 'telegram_mass_broadcast',
      meta: {
        actor_type: isSystemActor ? 'system' : 'user',
        actor_label: isSystemActor ? 'broadcast-dispatcher' : undefined,
        source: isSystemActor ? 'scheduled_dispatcher' : undefined,
        sent: totalSent,
        failed: totalFailed,
        total: totalSent + totalFailed,
        total_sent: totalSent,
        total_failed: totalFailed,
        total_skipped: totalSkipped,
        skipped_no_matching_bot: totalSkippedNoMatchingBot,
        skipped_duplicate: totalSkippedDuplicate,
        per_bot: perBotArr,
        primary_bot_id: primaryBotId,
        selected_bot_ids: selectedBotIds,
        message_preview: resolveSystemTokens(message, broadcastNow)
          .replace(/[,\s]*\{\{(?:contact\.)?(?:first_name|last_name|full_name|name|email|phone|telegram_username)\}\}[,\s]*/g, ' ')
          .replace(/\{\{cf\.product\.[^}]+\}\}/g, '')
          .replace(/\s{2,}/g, ' ')
          .trim()
          .substring(0, 80),
        message_template: message,
        template_type: templateType || 'general',
        live_event_id: liveEventId || null,
        include_button: includeButton,
        button_text: includeButton ? (buttonText || 'Открыть платформу') : null,
        button_url: (includeButton && !isWebinarInvite) ? appUrl : null,
        additional_button: includeButton && !isWebinarInvite ? additionalButton : null,
        has_media: !!mediaBuffer,
        media_type: mediaType,
        filters,
        tokens_used_contact: tokensInfo.contact,
        tokens_used_system: tokensInfo.system,
        tokens_used_cf_ids: cfFieldIds,
        cf_product_id: productContextId,
        cf_tokens_ignored: cfTokensIgnored,
        analytics_campaign_id: analyticsContext.campaignId,
        analytics_run_id: analyticsContext.runId,
      },
    });

    console.log(`Broadcast complete: sent=${totalSent}, failed=${totalFailed}, skipped=${totalSkipped}`);

    return new Response(
      JSON.stringify({
        success: true,
        sent: totalSent,
        failed: totalFailed,
        skipped: totalSkipped,
        skipped_no_matching_bot: totalSkippedNoMatchingBot,
        skipped_duplicate: totalSkippedDuplicate,
        per_bot: perBotArr,
        primary_bot_id: primaryBotId,
        selected_bot_ids: selectedBotIds,
        analytics_campaign_id: analyticsContext.campaignId,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Mass broadcast error:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return new Response(
      JSON.stringify({ error: errorMessage }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
})(req);
});
