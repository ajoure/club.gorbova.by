import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { emailRunProgress, emailDispatchClaim, emailDispatchCompletion } from './emailRunProgress.ts';
import { drainFunnelQueue } from '../_shared/telegram-funnel.ts';
import { resolveWebinarBroadcastCounts } from "./webinarRegistration.ts";
/**
 * process-scheduled-broadcasts
 *
 * Single shared cron dispatcher for ALL scheduled and recurring broadcasts.
 * Pattern mirrors live-event-notifications-cron, but for broadcast_templates.
 *
 * Triggers:
 *   - cron (every minute)
 *   - manual: POST { dry_run?: bool, force_template_id?: uuid }
 *
 * Guards:
 *   1) broadcast_dispatcher_config.enabled  → controlled skip if false
 *   2) broadcast_dispatcher_config.production_approved → only dry_run allowed otherwise
 *   3) broadcast_runs UNIQUE idempotency_key → prevents double-send across cron tick overlap
 *   4) anti-empty-audience guard → never sends if audience_count = 0 (logs as skipped)
 */

import { hasQuestionnaireLinks, questionnaireThanksSlug, renderQuestionnaireBroadcast } from './questionnaireBroadcast.ts';

import { createClient } from 'npm:@supabase/supabase-js@2.45.0';
import { additionalTelegramButtonFromMetadata } from './broadcastButtons.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-broadcast-internal-secret, x-broadcast-cron-secret',
};

interface DispatchRequest {
  dry_run?: boolean;
  force_template_id?: string;
  force_execute?: boolean;
  force_secret?: string;
}

interface BroadcastTemplate {
  id: string;
  name: string;
  status: string;
  send_mode: string;
  channels: string[];
  channel: string;
  message_text: string | null;
  button_text: string | null;
  button_url: string | null;
  email_subject: string | null;
  email_body_html: string | null;
  audience_filters: Record<string, unknown> | null;
  media_storage_path: string | null;
  media_type: string | null;
  media_file_name: string | null;
  recurrence_rule: Record<string, unknown> | null;
  next_run_at: string | null;
  last_run_at: string | null;
  total_runs: number;
  email_only_when_no_telegram: boolean;
  template_type: string | null;
  live_event_id: string | null;
  trigger_kind?: string | null;
  metadata?: Record<string, unknown> | null;
  /** Local proof of the marker acquired by this invocation, never inherited from a read. */
  owned_email_queue_dispatch_started_at?: string | null;
}

interface AutomationDelivery {
  id: string;
  template_id: string;
  user_id: string;
  event_key: string;
  channel?: string | null;
}

interface BroadcastFunctionResult {
  success?: boolean;
  sent?: number;
  failed?: number;
  skipped?: number;
  queued?: number;
  delivery_pending?: boolean;
  unknown?: number;
  per_bot?: unknown;
  error?: string;
}

function jsonRes(payload: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(payload), {
    ...(init ?? {}),
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
}

Deno.serve(async (req) => {
if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
return withAdminMfaGate(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  // This endpoint performs real scheduled sends and must never be public.
  // Accept the exact service key, the dispatcher-to-sender internal secret,
  // or the dedicated pg_cron secret verified against Vault by a service-only RPC.
  const authorization = req.headers.get('Authorization') || '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
  const apiKey = req.headers.get('apikey') || '';
  const internalHeader = req.headers.get('x-broadcast-internal-secret') || '';
  const cronHeader = req.headers.get('x-broadcast-cron-secret') || '';
  const internalSecret = Deno.env.get('BROADCAST_INTERNAL_SECRET') || Deno.env.get('BROADCAST_FORCE_SECRET') || '';
  const isServiceCaller = Boolean(supabaseServiceKey && (bearer === supabaseServiceKey || apiKey === supabaseServiceKey));
  const isInternalCaller = Boolean(internalSecret && internalHeader === internalSecret);

  const supabase = createClient(supabaseUrl, supabaseServiceKey);
  let isCronCaller = false;
  if (cronHeader) {
    const { data: cronSecretValid, error: cronSecretError } = await supabase
      .rpc('verify_broadcast_dispatcher_cron_secret', { _candidate: cronHeader });
    isCronCaller = !cronSecretError && cronSecretValid === true;
  }

  if (!isServiceCaller && !isInternalCaller && !isCronCaller) {
    return jsonRes({ ok: false, error: 'Доступ к планировщику запрещён' }, { status: 401 });
  }

  let reqBody: DispatchRequest = {};
  try { reqBody = await req.json(); } catch { /* empty body ok for cron */ }

  const isDryRun = reqBody.dry_run === true;
  const forceTemplateId = reqBody.force_template_id || null;
  const forceExecute = reqBody.force_execute === true;
  const providedForceSecret = reqBody.force_secret || null;

  // ===== Force-execute path (PATCH-D lite, Sprint B safety) =====
  // If force_execute=true + force_template_id + valid force_secret:
  //   - bypass Guard 1 (kill-switch) AND Guard 2 (production_approved)
  //   - process EXACTLY one template (force_template_id), never picks other due templates
  //   - parallel cron tick that runs WITHOUT force_secret stays gated by Guards 1/2 as usual,
  //     so other due templates (e.g. "Тест 1") cannot leak through
  let forceAuthorized = false;
  if (forceExecute) {
    if (!forceTemplateId) {
      return jsonRes({ ok: false, error: 'force_execute_requires_template_id' }, { status: 400 });
    }
    if (isDryRun) {
      return jsonRes({ ok: false, error: 'force_execute_incompatible_with_dry_run' }, { status: 400 });
    }
    const expectedSecret = Deno.env.get('BROADCAST_FORCE_SECRET');
    if (!expectedSecret || !providedForceSecret || providedForceSecret !== expectedSecret) {
      console.warn('[broadcast-dispatcher] force_execute denied: invalid secret');
      return jsonRes({ ok: false, error: 'invalid_force_secret' }, { status: 403 });
    }
    forceAuthorized = true;
    console.log(`[broadcast-dispatcher] FORCE_EXECUTE authorized for template ${forceTemplateId}`);
  }

  // ===== Guard 1: kill-switch =====
  const { data: config, error: cfgErr } = await supabase
    .from('broadcast_dispatcher_config')
    .select('enabled, production_approved')
    .eq('id', 1)
    .single();

  if (cfgErr) {
    console.error('[broadcast-dispatcher] config read failed:', cfgErr);
    return jsonRes({ ok: false, error: 'config_read_failed' }, { status: 500 });
  }

  if (!config?.enabled && !forceAuthorized) {
    console.log('[broadcast-dispatcher] kill-switch off — controlled skip');
    return jsonRes({
      ok: true, controlled_skip: true, reason: 'dispatcher_disabled',
      processed: 0, sent: 0, failed: 0,
    });
  }

  // ===== Guard 2: production approval =====
  if (!isDryRun && !config.production_approved && !forceAuthorized) {
    console.log('[broadcast-dispatcher] production not approved — only dry_run allowed');
    return jsonRes({
      ok: true, controlled_skip: true, reason: 'production_not_approved',
      hint: 'Set broadcast_dispatcher_config.production_approved=true or pass dry_run=true',
      processed: 0, sent: 0, failed: 0,
    });
  }

  // Same cron secret, kill switch and production approval gates apply to funnel queues.
  // Never turn a forced unrelated template or a dry-run into a funnel dispatch.
  if(!isDryRun && !forceTemplateId){
    try { await drainFunnelQueue(supabase,{supabaseUrl}); }
    catch { console.error('[broadcast-dispatcher] funnel_queue_unresolved'); }
  }

  // ===== Pick due templates =====
  // PATCH-E: regular cron requires approval_status='approved'.
  // Forced path (force_execute + force_secret) may bypass approval — it is already gated by secret + RBAC at the caller.
  const nowIso = new Date().toISOString();
  let query = supabase
    .from('broadcast_templates')
    .select('*')
    .in('status', ['scheduled', 'recurring'])
    .eq('approval_status', 'approved')
    .not('next_run_at', 'is', null)
    .lte('next_run_at', nowIso)
    .limit(50);

  if (forceTemplateId) {
    // Forced single-template path — bypasses approval (force_secret already validated).
    query = supabase.from('broadcast_templates').select('*').eq('id', forceTemplateId).limit(1);
  }

  const { data: templates, error: tplErr } = await query;
  if (tplErr) {
    console.error('[broadcast-dispatcher] template fetch failed:', tplErr);
    return jsonRes({ ok: false, error: 'template_fetch_failed' }, { status: 500 });
  }

  const list = (templates || []) as BroadcastTemplate[];
  console.log(`[broadcast-dispatcher] picked ${list.length} template(s), dry_run=${isDryRun}`);

  let totalSent = 0, totalFailed = 0, totalSkipped = 0;
  const perTemplateLog: unknown[] = [];

  // Existing approved minute cron processes the durable manual and scheduled
  // email payload queue. Force-template and read-only invocations never drain it.
  if (isCronCaller && !isDryRun && !forceTemplateId) {
    const { data, error } = await supabase.functions.invoke('email-mass-broadcast', {
      headers: { 'x-system-actor': 'broadcast-dispatcher', 'x-broadcast-internal-secret': internalSecret },
      body: { action: 'process_manual_email_queue' },
    });
    perTemplateLog.push({ manual_email_queue: error ? { error: 'email_queue_worker_failed' } : data });
    const smsQueue = await supabase.functions.invoke('websms-send', {
      headers: { 'x-system-actor': 'broadcast-dispatcher', 'x-broadcast-internal-secret': internalSecret },
      body: { action: 'process_sms_queue' },
    });
    perTemplateLog.push({ sms_queue: smsQueue.error ? { error: 'sms_queue_worker_unresolved' } : smsQueue.data });
  }


  // Event-driven education broadcasts use a durable, idempotent queue. The
  // same dispatcher processes them so scheduling, kill-switch and audit rules
  // stay in one existing broadcast subsystem.
  if (!isDryRun) {
    const { data: claimed, error: claimError } = await supabase
      .rpc('claim_broadcast_automation_deliveries', { _limit: 50 });
    if (claimError) {
      console.error('[broadcast-dispatcher] automation claim failed:', claimError);
      perTemplateLog.push({ automation_error: 'automation_claim_failed' });
    } else {
      for (const delivery of (claimed || []) as AutomationDelivery[]) {
        try {
          const { data: automationTemplate, error: templateError } = await supabase
            .from('broadcast_templates')
            .select('*')
            .eq('id', delivery.template_id)
            .eq('status', 'recurring')
            .eq('approval_status', 'approved')
            .maybeSingle();
          if (templateError || !automationTemplate) {
            throw new Error('Автоматическая рассылка выключена или не одобрена');
          }
          const eventTemplate = automationTemplate as BroadcastTemplate;
          const isSiteFormEvent = eventTemplate.trigger_kind === 'site_form_event';
          if (isSiteFormEvent && !['email','telegram','sms'].includes(delivery.channel || '')) {
            throw new Error('Канал события анкеты не указан');
          }
          if (isSiteFormEvent) {
            const { data: allowed, error: eligibilityError } = await supabase.rpc('site_questionnaire_delivery_allowed', { p_delivery_id: delivery.id });
            if (eligibilityError || allowed !== true) throw new Error('Событие анкеты отменено или больше не соответствует правилу');
            const { data: profile, error: profileError } = await supabase.from('profiles')
              .select('id,status,is_archived,merged_to_profile_id').eq('user_id',delivery.user_id).single();
            const { data: account, error: accountError } = await supabase.auth.admin.getUserById(delivery.user_id);
            const bannedUntil = (account.user as (typeof account.user & { banned_until?: string }))?.banned_until;
            if (profileError || accountError || !account.user?.email_confirmed_at ||
                !profile || profile.status !== 'active' || profile.is_archived || profile.merged_to_profile_id ||
                (bannedUntil && new Date(bannedUntil).getTime() > Date.now())) {
              throw new Error('Получатель уведомления анкеты недоступен');
            }
          }
          const eventChannels = isSiteFormEvent ? [delivery.channel!]
            : eventTemplate.channels?.length ? eventTemplate.channels : [eventTemplate.channel];
          const internalSecret = Deno.env.get('BROADCAST_INTERNAL_SECRET') || Deno.env.get('BROADCAST_FORCE_SECRET') || '';
          const systemHeaders = {
            'x-system-actor': 'broadcast-dispatcher',
            'x-broadcast-internal-secret': internalSecret,
          };
          let sent = 0;
          let failed = 0;
          let smsUnresolved = false;
          const analyticsCampaignId = isSiteFormEvent ? delivery.id : crypto.randomUUID();
          for (const channel of eventChannels) {
            const directFilters = {
              ...(eventTemplate.audience_filters || {}),
              direct_user_ids: [delivery.user_id],
            };
            if (channel === 'telegram') {
              let buttonUrl = eventTemplate.button_url;
              let additionalButton = buttonUrl ? additionalTelegramButtonFromMetadata(eventTemplate.metadata) : null;
              let eventMessage = eventTemplate.message_text || '';
              let protectedUrls: string[] = [];
              if (hasQuestionnaireLinks(eventMessage, [buttonUrl || '', additionalButton?.url || ''])) {
                if (!isSiteFormEvent) throw new Error('questionnaire_tokens_wrong_event');
                const condition = eventTemplate.metadata?.site_form_condition as { page_id?: string; block_id?: string; submissions_from?: string } | undefined;
                if (!condition?.page_id || !condition.block_id || !condition.submissions_from || !Number.isFinite(Date.parse(condition.submissions_from))) throw new Error('questionnaire_condition_missing');
                const { data: source, error: sourceError } = await supabase.from('site_pages')
                  .select('id,workspace_id,status,blocks').eq('id', condition.page_id).single();
                if (sourceError || !source) throw new Error('questionnaire_source_missing');
                const origin = Deno.env.get('PUBLIC_APP_HOST') || 'https://gorbova.by';
                const slug = questionnaireThanksSlug(source, condition.block_id, origin);
                const { data: thanks, error: thanksError } = await supabase.from('site_pages')
                  .select('id,workspace_id,status,slug,blocks').eq('workspace_id', source.workspace_id)
                  .eq('slug', slug).eq('status', 'published').single();
                if (thanksError || !thanks) throw new Error('questionnaire_thanks_missing');
                const buttons = buttonUrl ? [{ text: eventTemplate.button_text || 'Открыть платформу', url: buttonUrl }, ...(additionalButton ? [additionalButton] : [])] : [];
                const rendered = renderQuestionnaireBroadcast(eventMessage, source, condition.block_id, thanks, origin, buttons);
                eventMessage = rendered.message;
                protectedUrls = rendered.protectedUrls;
                buttonUrl = rendered.buttons[0]?.url || null;
                additionalButton = rendered.buttons[1] || null;
                const { data: primaryBots, error: botError } = await supabase.from('telegram_bots')
                  .select('id').eq('status', 'active').eq('is_primary', true);
                const selectedBots = eventTemplate.audience_filters?.bot_ids;
                if (botError || primaryBots?.length !== 1 || !Array.isArray(selectedBots) ||
                    selectedBots.length !== 1 || selectedBots[0] !== primaryBots[0].id) throw new Error('questionnaire_primary_bot_invalid');
              }
              const { data, error } = await supabase.functions.invoke('telegram-mass-broadcast', {
                headers: systemHeaders,
                body: {
                  message: eventMessage,
                  questionnaire_protected_urls: protectedUrls,
                  include_button: !!buttonUrl,
                  button_text: eventTemplate.button_text || undefined,
                  button_url: buttonUrl || undefined,
                  additional_button: additionalButton || undefined,
                  filters: directFilters,
                  media_storage_path: eventTemplate.media_storage_path || undefined,
                  media_type: eventTemplate.media_type || undefined,
                  media_file_name: eventTemplate.media_file_name || undefined,
                  analytics_campaign_id: analyticsCampaignId,
                  analytics_campaign_name: eventTemplate.name,
                  analytics_template_id: eventTemplate.id,
                  analytics_send_mode: 'event',
                },
              });
              if (error) throw new Error(error.message);
              sent += Number((data as BroadcastFunctionResult | null)?.sent || 0);
              failed += Number((data as BroadcastFunctionResult | null)?.failed || 0);
            } else if (channel === 'sms') {
              const { data, error } = await supabase.functions.invoke('websms-send', {
                headers: systemHeaders,
                body: { action: 'broadcast', request_id: delivery.id,
                  text: eventTemplate.metadata?.sms_text || '', filters: directFilters,
                  analytics_campaign_id: analyticsCampaignId, analytics_template_id: eventTemplate.id,
                  analytics_automation_delivery_id: delivery.id },
              });
              // A lost response never proves failure or authorizes another paid send.
              if (error || data?.error) { smsUnresolved = true; continue; }
              sent += Number(data?.sent || 0); failed += Number(data?.failed || 0);
              smsUnresolved ||= Number(data?.unknown || 0) > 0 || Number(data?.queued || 0) > 0;
            } else if (channel === 'email') {
              const { data, error } = await supabase.functions.invoke('email-mass-broadcast', {
                headers: systemHeaders,
                body: {
                  subject: eventTemplate.email_subject || '',
                  html: eventTemplate.email_body_html || '',
                  filters: directFilters,
                  analytics_campaign_id: analyticsCampaignId,
                  analytics_campaign_name: eventTemplate.name,
                  analytics_template_id: eventTemplate.id,
                  analytics_send_mode: 'event',
                },
              });
              if (error) throw new Error(error.message);
              sent += Number((data as BroadcastFunctionResult | null)?.sent || 0);
              failed += Number((data as BroadcastFunctionResult | null)?.failed || 0);
            }
          }
          const status = smsUnresolved ? 'processing' : sent > 0 && failed === 0 ? 'sent' : 'failed';
          await supabase.from('broadcast_automation_deliveries').update({
            status,
            sent_at: status === 'sent' ? new Date().toISOString() : null,
            error: smsUnresolved ? 'sms_delivery_unresolved_no_retry' : status === 'sent' ? null : 'Не удалось доставить автоматическое сообщение',
          }).eq('id', delivery.id);
          totalSent += sent;
          totalFailed += failed;
          perTemplateLog.push({ template_id: delivery.template_id, event_key: delivery.event_key, sent, failed });
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Неизвестная ошибка';
          await supabase.from('broadcast_automation_deliveries').update({ status: 'failed', error: message }).eq('id', delivery.id);
          totalFailed += 1;
          perTemplateLog.push({ template_id: delivery.template_id, event_key: delivery.event_key, error: message });
        }
      }
    }
  }

  for (const tpl of list) {
    const channels = (tpl.channels && tpl.channels.length > 0)
      ? tpl.channels
      : (tpl.channel ? [tpl.channel] : []);

    if (channels.length === 0) {
      console.warn(`[broadcast-dispatcher] template ${tpl.id} has no channels — skip`);
      continue;
    }

    const triggeredBy = isDryRun
      ? 'dry_run'
      : (tpl.send_mode === 'recurring' ? 'recurring' : 'scheduled');

    // Resolve before acquiring the slot, so a failed restricted lookup cannot strand a claim.
    let aud: Record<string, unknown>;
    let smsCount = 0;
    try {
      if (channels.includes('sms')) {
        const preview = await supabase.functions.invoke('websms-send', {
          headers: { 'x-system-actor': 'broadcast-dispatcher', 'x-broadcast-internal-secret': internalSecret },
          body: { action: 'broadcast', dry_run: true, filters: tpl.audience_filters || {} },
        });
        if (preview.error || !Number.isSafeInteger(preview.data?.sms_count) || preview.data.sms_count < 0) throw new Error('sms_audience_unavailable');
        smsCount = preview.data.sms_count;
      }
      if (!channels.some(channel => channel === 'telegram' || channel === 'email')) {
        aud = { telegram_count: 0, email_count: 0, total_count: 0 };
      } else if (tpl.audience_filters?.webinar_registration !== undefined) {
        aud = await resolveWebinarBroadcastCounts(supabase, tpl.audience_filters, tpl.email_only_when_no_telegram, channels);
      } else {
        const { data, error } = await supabase.rpc('resolve_broadcast_audience', {
          _filters: { ...(tpl.audience_filters || {}), __system_bypass: true },
        });
        if (error) throw error;
        aud = (data ?? {}) as Record<string, unknown>;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      perTemplateLog.push({ template_id: tpl.id, error: `audience_failed: ${message}` });
      totalFailed += 1;
      if (!isDryRun && tpl.audience_filters?.webinar_registration !== undefined) {
        // Operator must correct/re-schedule; never claim or send a broken audience.
        await supabase.from('broadcast_templates').update({ status: 'draft', send_mode: 'manual', next_run_at: null })
          .eq('id', tpl.id).eq('next_run_at', tpl.next_run_at);
      }
      continue;
    }
    const tgCount = Number(aud.telegram_count || 0);
    const emailCount = Number(aud.email_count || 0);
    const totalCount = Number(aud.total_count || 0);

    // ===== Atomic lock: prevent the next cron tick from re-picking this template =====
    // Bug fix (29.04.2026): без этого замка между тиками cron шаблон оставался
    // status='scheduled' с next_run_at <= now() до самого вызова advanceTemplate(),
    // и параллельный/следующий тик отправлял те же сообщения повторно (по 2-3 раза).
    // Skip lock for: dry_run (read-only), force_template_id (operator override).
    // Stable slot key for idempotency — origin scheduled slot, не «минута запуска».
    const slotKey: string = (tpl.next_run_at as string) || `force:${nowIso}`;
    const emailDispatchStartedAt = new Date().toISOString();
    if (!isDryRun && !forceTemplateId && tpl.next_run_at) {
      const { data: lockedRows, error: lockErr } = await supabase
        .from('broadcast_templates')
        .update(emailDispatchClaim(channels, emailDispatchStartedAt))
        .eq('id', tpl.id)
        .eq('next_run_at', tpl.next_run_at)
        .is('email_queue_dispatch_started_at', null)
        .select('id');
      if (lockErr) {
        console.error(`[broadcast-dispatcher] lock failed for ${tpl.id}:`, lockErr);
        perTemplateLog.push({ template_id: tpl.id, error: `lock_failed: ${lockErr.message}` });
        continue;
      }
      if (!lockedRows || lockedRows.length === 0) {
        console.log(`[broadcast-dispatcher] template ${tpl.id} already locked by parallel tick — skip`);
        perTemplateLog.push({ template_id: tpl.id, skipped: 'lock_lost_to_parallel_tick' });
        continue;
      }
      if (channels.includes('email')) tpl.owned_email_queue_dispatch_started_at = emailDispatchStartedAt;
    } else if (!isDryRun && forceTemplateId && channels.includes('email')) {
      // A force run keeps its original next_run_at until normal advancement,
      // but still owns the same preparation marker as a scheduled dispatch.
      const { data: markedRows, error: markerError } = await supabase.from('broadcast_templates')
        .update(emailDispatchClaim(channels, emailDispatchStartedAt, true))
        .eq('id', tpl.id).is('email_queue_dispatch_started_at', null).select('id');
      if (markerError || !markedRows?.length) {
        perTemplateLog.push({ template_id: tpl.id, error: 'email_dispatch_already_claimed_or_unavailable' });
        continue;
      }
      tpl.owned_email_queue_dispatch_started_at = emailDispatchStartedAt;
    }

    // ===== Anti-empty-audience guard =====
    // SAFETY: never mark template as 'sent' on empty audience.
    //  - scheduled  → revert to 'draft', clear next_run_at, requires operator action
    //  - recurring  → roll forward next_run_at to the next slot (skip cycle), keep status
    //  - dry_run    → just record skipped run, no template mutation
    if (totalCount === 0 && smsCount === 0) {
      console.warn(`[broadcast-dispatcher] template ${tpl.id} empty audience — skipping send`);
      for (const channel of channels) {
        const idemKey = `tpl:${tpl.id}:${channel}:${slotKey}:${triggeredBy}`;
        await supabase.from('broadcast_runs').insert({
          template_id: tpl.id,
          channel,
          dry_run: isDryRun,
          triggered_by: triggeredBy,
          idempotency_key: idemKey,
          audience_count: 0,
          skipped_count: 1,
          
          finished_at: new Date().toISOString(),
          error: 'empty_audience',
          audience_snapshot: { telegram_count: tgCount, email_count: emailCount, total_count: 0 },
        });
      }
      totalSkipped += 1;

      if (!isDryRun) {
        const nowIso2 = new Date().toISOString();
        if (tpl.send_mode === 'recurring' && tpl.recurrence_rule) {
          // Skip this cycle — roll forward to next slot. Status stays 'recurring'.
          const { data: nextTs, error: computeError } = await supabase
            .rpc('compute_next_broadcast_run', { rule: tpl.recurrence_rule, from_ts: nowIso2 });
          if (computeError) {
            perTemplateLog.push({ template_id: tpl.id, error: 'compute_next_failed_dispatch_unresolved' });
            continue;
          }
          await updateTemplateSchedule(supabase, tpl, {
            last_run_at: nowIso2,
            next_run_at: nextTs ?? null,
            // do NOT increment total_runs/sent_count — nothing was sent
          });
        } else {
          // One-shot scheduled: revert to draft so it does NOT re-pick infinitely,
          // but is also NOT falsely marked as 'sent'. Operator must re-schedule.
          await updateTemplateSchedule(supabase, tpl, {
            status: 'draft',
            send_mode: 'manual',
            next_run_at: null,
            last_run_at: nowIso2,
          });
        }

        // Audit log: explicit warning so operator sees it.
        // audit_logs schema has no entity_type/entity_id — embed in meta.
        await supabase.from('audit_logs').insert({
          action: 'broadcast_empty_audience_skip',
          actor_type: 'system',
          actor_label: 'broadcast-dispatcher',
          meta: {
            entity_type: 'broadcast_template',
            entity_id: tpl.id,
            template_name: tpl.name,
            send_mode: tpl.send_mode,
            channels,
            audience_filters: tpl.audience_filters,
            resolution: tpl.send_mode === 'recurring' ? 'cycle_skipped' : 'reverted_to_draft',
          },
        });
      }

      perTemplateLog.push({ template_id: tpl.id, skipped: 'empty_audience', resolution: tpl.send_mode === 'recurring' ? 'cycle_skipped' : 'reverted_to_draft' });
      continue;
    }

    // Per-channel send
    let templateSent = 0, templateFailed = 0;
    let emailPending = false;
    // Telegram and Email executions of one scheduled template share one
    // campaign id, while retaining their existing per-channel run ids.
    const analyticsCampaignId = crypto.randomUUID();

    for (const channel of channels) {
      const idemKey = `tpl:${tpl.id}:${channel}:${slotKey}:${triggeredBy}`;

      // Pre-insert run row (UNIQUE on idempotency_key blocks duplicates)
      const { data: runRow, error: insErr } = await supabase
        .from('broadcast_runs')
        .insert({
          template_id: tpl.id,
          channel,
          dry_run: isDryRun,
          triggered_by: triggeredBy,
          idempotency_key: idemKey,
          audience_count: channel === 'telegram' ? tgCount : channel === 'sms' ? smsCount : emailCount,
          audience_snapshot: {
            telegram_count: tgCount,
            sms_count: smsCount,
            email_count: emailCount,
            total_count: totalCount,
            email_only_when_no_telegram: tpl.email_only_when_no_telegram,
          },
        })
        .select('id')
        .maybeSingle();

      if (insErr) {
        // Likely unique violation = another tick already started this run; safe to skip
        console.log(`[broadcast-dispatcher] idempotency hit for ${idemKey}: ${insErr.message}`);
        continue;
      }

      const runId = runRow?.id;

      if (isDryRun) {
        // Dry-run: do not actually invoke broadcast functions, just record snapshot
        await supabase.from('broadcast_runs')
          .update({
            finished_at: new Date().toISOString(),
            sent_count: 0,
            failed_count: 0,
            skipped_count: 0,
          })
          .eq('id', runId);
        continue;
      }

      // ===== Real send: invoke existing broadcast edge function =====
      // System-actor bypass: dispatcher authenticates via x-broadcast-internal-secret.
      // No user JWT involved — the broadcast functions accept this only when the
      // matching env secret is present (BROADCAST_INTERNAL_SECRET / BROADCAST_FORCE_SECRET).
      const internalSecret =
        Deno.env.get('BROADCAST_INTERNAL_SECRET') ||
        Deno.env.get('BROADCAST_FORCE_SECRET') ||
        '';
      const systemHeaders: Record<string, string> = {
        'x-system-actor': 'broadcast-dispatcher',
        'x-broadcast-internal-secret': internalSecret,
      };

      try {
        let result: BroadcastFunctionResult;
        if (channel === 'telegram') {
          // Build audience_filters with email_only_when_no_telegram is irrelevant for TG
          const tgFilters = tpl.audience_filters || {};
          const { data, error } = await supabase.functions.invoke('telegram-mass-broadcast', {
            headers: systemHeaders,
            body: {
              message: tpl.message_text || '',
              include_button: !!tpl.button_url,
              button_text: tpl.button_text || undefined,
              button_url: tpl.button_url || undefined,
              additional_button: tpl.template_type === 'webinar_invite' || !tpl.button_url ? undefined : additionalTelegramButtonFromMetadata(tpl.metadata) || undefined,
              filters: tgFilters,
              media_storage_path: tpl.media_storage_path || undefined,
              media_type: tpl.media_type || undefined,
              media_file_name: tpl.media_file_name || undefined,
              template_type: tpl.template_type || undefined,
              live_event_id: tpl.live_event_id || undefined,
              analytics_campaign_id: analyticsCampaignId,
              analytics_campaign_name: tpl.name,
              analytics_template_id: tpl.id,
              analytics_run_id: runId,
              analytics_send_mode: tpl.send_mode === 'recurring' ? 'recurring' : 'scheduled',
            },
          });
          if (error) throw new Error(error.message);
          result = (data || {}) as BroadcastFunctionResult;
        } else if (channel === 'sms') {
          if (!runId) throw new Error('sms_run_identity_required');
          const { data, error } = await supabase.functions.invoke('websms-send', {
            headers: systemHeaders,
            body: { action: 'broadcast', request_id: runId, text: tpl.metadata?.sms_text || '',
              filters: tpl.audience_filters || {}, analytics_campaign_id: analyticsCampaignId,
              analytics_template_id: tpl.id, analytics_run_id: runId },
          });
          if (error || data?.error) throw new Error('sms_dispatch_unresolved_no_retry');
          result = data as BroadcastFunctionResult;
        } else if (channel === 'email') {
          // email channel: optionally narrow audience to "no telegram"
          let emailFilters: Record<string, unknown> = tpl.audience_filters || {};
          if (tpl.email_only_when_no_telegram) {
            emailFilters = { ...emailFilters, only_no_telegram: true };
          }
          const { data, error } = await supabase.functions.invoke('email-mass-broadcast', {
            headers: systemHeaders,
            body: {
              subject: tpl.email_subject || '',
              html: tpl.email_body_html || '',
              filters: emailFilters,
              analytics_campaign_id: analyticsCampaignId,
              analytics_campaign_name: tpl.name,
              analytics_template_id: tpl.id,
              analytics_run_id: runId,
              analytics_send_mode: tpl.send_mode === 'recurring' ? 'recurring' : 'scheduled',
            },
          });
          if (error) throw new Error(error.message);
          result = (data || {}) as BroadcastFunctionResult;
        } else { throw new Error('broadcast_channel_unsupported'); }

        const sent = Number(result.sent || 0);
        const failed = Number(result.failed || 0);
        const skipped = Number(result.skipped || 0);
        templateSent += sent;
        templateFailed += failed;
        const queuedEmail = channel === 'email' && result.delivery_pending === true;
        emailPending ||= queuedEmail;

        await supabase.from('broadcast_runs').update({
          ...emailRunProgress(queuedEmail, { sent, failed, skipped }, new Date().toISOString()),
          error: channel === 'sms' && Number(result.unknown || 0) > 0 ? 'sms_delivery_unknown_no_retry' : null,
          audience_snapshot: {
            telegram_count: tgCount,
            email_count: emailCount,
            total_count: totalCount,
            email_only_when_no_telegram: tpl.email_only_when_no_telegram,
            per_bot: result.per_bot ?? null,
            sms_count: smsCount,
            sms_queued: channel === 'sms' ? result.queued ?? null : null,
            email_queued: queuedEmail ? result.queued ?? null : null,
            sms_unknown: result.unknown ?? null,
          },
        }).eq('id', runId);
      } catch (e) {
        const msg = (e as Error).message;
        console.error(`[broadcast-dispatcher] send failed tpl=${tpl.id} ch=${channel}: ${msg}`);
        await supabase.from('broadcast_runs').update({
          // A lost enqueue response is not proof that no payload committed.
          // Never finish or retry that run while its queue outcome is unknown.
          ...(channel === 'email' ? {} : { finished_at: new Date().toISOString() }),
          error: channel === 'email' ? 'email_enqueue_unresolved_no_retry' : msg,
        }).eq('id', runId);
        if (channel === 'email') emailPending = true;
        templateFailed += 1;
      }
    }

    totalSent += templateSent;
    totalFailed += templateFailed;

    // Advance template state
    if (!isDryRun) {
      await advanceTemplate(supabase, tpl, false, templateSent, templateFailed, emailPending);
    }

    perTemplateLog.push({
      template_id: tpl.id,
      name: tpl.name,
      channels,
      sent: templateSent,
      failed: templateFailed,
    });
  }

  // ===== System-actor audit log =====
  if (!isDryRun && list.length > 0) {
    await supabase.from('audit_logs').insert({
      action: forceAuthorized ? 'broadcast_dispatcher_force_run' : 'broadcast_dispatcher_run',
      actor_type: 'system',
      actor_label: forceAuthorized ? 'broadcast-dispatcher-force' : 'broadcast-dispatcher',
      meta: {
        entity_type: 'broadcast_template',
        entity_id: forceTemplateId || null,
        force_authorized: forceAuthorized,
        processed_templates: list.length,
        sent: totalSent,
        failed: totalFailed,
        skipped: totalSkipped,
        details: perTemplateLog,
      },
    });
  }

  return jsonRes({
    ok: true,
    dry_run: isDryRun,
    processed: list.length,
    sent: totalSent,
    failed: totalFailed,
    skipped: totalSkipped,
    templates: perTemplateLog,
  });
})(req);
});

/**
 * Advance template state after a run.
 *  - scheduled (one-shot): → status='sent'
 *  - recurring: recompute next_run_at via compute_next_broadcast_run()
 *               If returned null (past ends_at) → status='sent', next_run_at=null
 */
/** Release only our own marker, in the same mutation as schedule advancement. */
async function updateTemplateSchedule(
  supabase: ReturnType<typeof createClient<any>>,
  tpl: BroadcastTemplate,
  patch: Record<string, unknown>,
) {
  const marker = tpl.owned_email_queue_dispatch_started_at;
  let update = supabase.from('broadcast_templates')
    .update(emailDispatchCompletion(patch, Boolean(marker))).eq('id', tpl.id);
  if (marker) update = update.eq('email_queue_dispatch_started_at', marker);
  const { data: updatedRows, error } = await update.select('id');
  if (error || (marker && !updatedRows?.length)) throw new Error('broadcast_schedule_advance_failed');
}

async function advanceTemplate(
  // Supabase JS 2.45 loses the concrete public schema through ReturnType unless
  // the generic database parameter is fixed; the runtime client remains typed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: ReturnType<typeof createClient<any>>,
  tpl: BroadcastTemplate,
  dryRun: boolean,
  sent = 0,
  failed = 0,
  emailPending = false,
) {
  if (dryRun) return;

  const nowIso = new Date().toISOString();

  if (tpl.send_mode === 'recurring' && tpl.recurrence_rule) {
    const { data: nextTs, error } = await supabase
      .rpc('compute_next_broadcast_run', { rule: tpl.recurrence_rule, from_ts: nowIso });

    if (error) {
      console.error(`[broadcast-dispatcher] compute_next failed for ${tpl.id}:`, error);
      return;
    }

    if (nextTs) {
      await updateTemplateSchedule(supabase, tpl, {
        last_run_at: nowIso,
        next_run_at: nextTs,
        total_runs: (tpl.total_runs || 0) + 1,
        ...(!emailPending ? {
          sent_count: ((tpl as unknown as { sent_count?: number }).sent_count || 0) + sent,
          failed_count: ((tpl as unknown as { failed_count?: number }).failed_count || 0) + failed,
        } : {}),
      });
    } else {
      // Past ends_at — finalize
      await updateTemplateSchedule(supabase, tpl, {
        ...(!emailPending ? { status: 'sent', sent_at: nowIso, sent_count: sent, failed_count: failed } : {}),
        last_run_at: nowIso,
        next_run_at: null,
        total_runs: (tpl.total_runs || 0) + 1,
      });
    }
  } else {
    // One-shot scheduled
    await updateTemplateSchedule(supabase, tpl, {
      // Do not overwrite SQL completion if the worker has already finished.
      ...(!emailPending ? { status: 'sent', sent_at: nowIso, sent_count: sent, failed_count: failed } : {}),
      last_run_at: nowIso,
      next_run_at: null,
      total_runs: (tpl.total_runs || 0) + 1,
    });
  }
}
