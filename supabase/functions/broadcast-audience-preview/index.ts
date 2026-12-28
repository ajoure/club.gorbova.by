import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
import { assertBroadcastEmailActivityReady, BroadcastEmailActivityError } from '../_shared/broadcastEmailActivity.ts';
import { resolveBroadcastFunnelPreview } from '../_shared/broadcastFunnelSegment.ts';
import { parseTelegramFunnelSegment, TelegramFunnelSegmentError } from '../_shared/telegram-funnel-segments.ts';
import { filterUsersByWebinarRegistration } from "../broadcast-audience-preview/webinarRegistration.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import { filterUsersByEducationCondition } from "../_shared/broadcastEducation.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
return withAdminMfaGate(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Метод не поддерживается" }, 405);

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Требуется авторизация" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const admin = createClient(supabaseUrl, serviceKey);
    const token = authHeader.slice("Bearer ".length);
    const { data: claims, error: claimsError } = await userClient.auth.getClaims(token);
    const userId = claims?.claims?.sub;
    if (claimsError || !userId) return json({ error: "Сессия недействительна" }, 401);

    const [{ data: canView }, { data: isAdmin }, { data: isSuperAdmin }] = await Promise.all([
      admin.rpc("has_admin_section_access", {
        _user_id: userId,
        _section_code: "communication",
        _min_level: "view",
      }),
      admin.rpc("has_role_v2", { _user_id: userId, _role_code: "admin" }),
      admin.rpc("has_role_v2", { _user_id: userId, _role_code: "super_admin" }),
    ]);
    if (!canView && !isAdmin && !isSuperAdmin) {
      return json({ error: "Недостаточно прав для просмотра аудитории рассылки" }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const pageOffset = body?.page_offset ?? 0;
    const pageLimit = body?.page_limit ?? 50;
    if (!Number.isSafeInteger(pageOffset) || pageOffset < 0 || pageOffset > 2147483647
      || !Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100) {
      return json({ error: "Некорректная страница получателей" }, 400);
    }
    const filters: Record<string, unknown> = body?.filters && typeof body.filters === "object" ? body.filters : {};
    await assertBroadcastEmailActivityReady(admin, filters);
    const emailMarker = Object.prototype.hasOwnProperty.call(filters, "email_activity") ? { email_activity_applied: true } : {};
    // The resolver delegates to contact/user-level RPCs which only accept the
    // bypass marker when auth.uid() is NULL (service role). The marker can
    // therefore never be used to escalate a browser session directly.
    const systemFilters = {
      ...filters, __system_bypass: true,
      __preview_offset: pageOffset, __preview_limit: pageLimit,
    };
    if (Object.prototype.hasOwnProperty.call(filters, "funnel_segment")) {
      // Funnel selection has the same manage boundary as the funnel editor.
      if (!isAdmin && !isSuperAdmin) {
        const { data: canManage } = await admin.rpc("has_admin_section_access", {
          _user_id: userId, _section_code: "communication", _min_level: "manage",
        });
        if (canManage !== true) return json({ error: "Недостаточно прав для выбора сегмента" }, 403);
      }
      parseTelegramFunnelSegment(filters.funnel_segment);
      const preview = await resolveBroadcastFunnelPreview(admin, filters, pageOffset, pageLimit, async (userIds) => {
        let eligible = await filterUsersByEducationCondition(admin, userIds, filters.education);
        if (filters.webinar_registration !== undefined) eligible = await filterUsersByWebinarRegistration(admin, [...eligible], filters.webinar_registration);
        return eligible;
      });
      return json({ ...preview, ...emailMarker });
    }
    if (filters.education || filters.webinar_registration !== undefined) {
      // Read bounded batches so PostgREST's row cap cannot hide later recipients.
      const userIds: string[] = [];
      for (let offset = 0; ; offset += 200) {
        const { data: candidates, error: usersError } = await admin.rpc(
          "resolve_broadcast_audience_user_ids_system", { _filters: systemFilters },
        ).order("user_id").range(offset, offset + 199);
        if (usersError) throw usersError;
        const batch = (candidates || []) as Array<{ user_id: string }>;
        let eligible = await filterUsersByEducationCondition(
          admin, batch.map((row) => row.user_id), filters.education,
        );
        if (filters.webinar_registration !== undefined) eligible = await filterUsersByWebinarRegistration(admin, [...eligible], filters.webinar_registration);
        userIds.push(...eligible);
        if (batch.length < 200) break;
      }
      const profiles = [];
      for (let offset = 0; offset < userIds.length; offset += 200) {
        const { data: batch, error: profilesError } = await admin
          .from("profiles")
          .select("id, user_id, full_name, email, telegram_username, telegram_user_id, is_archived, status")
          .in("user_id", userIds.slice(offset, offset + 200));
        if (profilesError) throw profilesError;
        profiles.push(...(batch || []));
      }
      const activeProfiles = (profiles || []).filter((profile) => (
        filters.include_archived === true || !(profile.is_archived || profile.status === "archived")
      )).sort((a, b) => {
        if (a.full_name === null && b.full_name !== null) return 1;
        if (a.full_name !== null && b.full_name === null) return -1;
        return (a.full_name || "").localeCompare(b.full_name || "", "ru") || a.id.localeCompare(b.id);
      });
      const telegramCount = activeProfiles.filter((profile) => profile.telegram_user_id).length;
      const emailCount = activeProfiles.filter((profile) => profile.email).length;
      return json({
        ...emailMarker,
        telegram_count: telegramCount,
        email_count: emailCount,
        email_active_count: emailCount,
        email_archived_count: 0,
        email_no_account_count: 0,
        total_count: new Set(activeProfiles.map((profile) => profile.user_id)).size,
        page_offset: pageOffset,
        page_limit: pageLimit,
        users: activeProfiles.slice(pageOffset, pageOffset + pageLimit).map((profile) => ({
          id: profile.id,
          full_name: profile.full_name,
          email: profile.email,
          telegram_username: profile.telegram_username,
          has_telegram: Boolean(profile.telegram_user_id),
          has_email: Boolean(profile.email),
          has_account: true,
          is_archived: Boolean(profile.is_archived || profile.status === "archived"),
        })),
      });
    }

    const { data, error } = await admin.rpc("resolve_broadcast_audience", { _filters: systemFilters });
    if (error) {
      console.error("[broadcast-audience-preview] resolve failed", error.code, error.message);
      return json({ error: "Не удалось рассчитать аудиторию. Повторите попытку." }, 500);
    }
    return json({ ...emailMarker, ...(data ?? {
      telegram_count: 0,
      email_count: 0,
      email_active_count: 0,
      email_archived_count: 0,
      email_no_account_count: 0,
      total_count: 0,
      users: [],
    }) });
  } catch (error) {
    if (error instanceof BroadcastEmailActivityError) return json({ error: "Некорректный фильтр по письмам" }, 400);
    if (error instanceof TelegramFunnelSegmentError) return json({ error: "Некорректный сегмент аудитории" }, 400);
    console.error("[broadcast-audience-preview] unexpected error", error);
    return json({ error: "Внутренняя ошибка расчёта аудитории" }, 500);
  }
})(req);
});
