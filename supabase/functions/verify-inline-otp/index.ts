import { withAdminMfaGate } from '../_shared/admin-mfa-gate.ts';
// verify-inline-otp
// Проверяет код из inline_otp_codes, mint'ит Supabase-сессию через
// admin.generateLink({ type: 'magiclink' }) → возвращает token_hash,
// который клиент затем обменивает на сессию через verifyOtp({ token_hash, type: 'magiclink' }).
//
// admin.generateLink НЕ отправляет письмо — только возвращает link/hash.

import { createClient } from "npm:@supabase/supabase-js@2";
import { hmacOtp } from "../_shared/inline-otp-crypto.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_ATTEMPTS = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface RequestBody {
  email?: string;
  code?: string;
  flowId?: string | null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
return withAdminMfaGate(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const pepper = Deno.env.get("INLINE_OTP_PEPPER") || "";
  if (!pepper) return json({ error: "server_misconfigured" }, 500);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const email = (body.email || "").toString().trim().toLowerCase();
  const code = (body.code || "").toString().replace(/\D/g, "").slice(0, 6);
  if (!EMAIL_RE.test(email)) return json({ error: "invalid_email" }, 400);
  if (code.length !== 6) return json({ error: "invalid_code" }, 400);

  // Latest active row for this email
  const { data: row, error: selErr } = await supabase
    .from("inline_otp_codes")
    .select("*")
    .eq("email", email)
    .is("used_at", null)
    .is("revoked_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (selErr) {
    console.error("[verify-inline-otp] select error:", selErr);
    return json({ error: "internal_error" }, 500);
  }
  if (!row) return json({ error: "no_active_code" }, 400);

  const candidate = await hmacOtp(code, row.salt, pepper);
  // The comparison and state transition are serialized in Postgres. A plain
  // read/update here loses attempts under concurrent invalid guesses and can
  // issue more than one session for the same code.
  const { data: consumeRows, error: consumeErr } = await supabase.rpc(
    "consume_inline_otp_attempt",
    {
      p_code_id: row.id,
      p_code_hash: candidate,
      p_max_attempts: MAX_ATTEMPTS,
    },
  );
  if (consumeErr) {
    console.error("[verify-inline-otp] atomic consume failed:", consumeErr);
    return json({ error: "internal_error" }, 500);
  }
  const consume = Array.isArray(consumeRows) ? consumeRows[0] : null;
  if (!consume) return json({ error: "no_active_code" }, 400);

  if (consume.status === "invalid") {
    return json({
      error: "invalid_code",
      attempts_left: Math.max(0, MAX_ATTEMPTS - Number(consume.attempts || 0)),
    }, 400);
  }
  if (consume.status === "locked") return json({ error: "locked" }, 429);
  if (consume.status === "expired") return json({ error: "expired" }, 400);
  if (consume.status !== "consumed") return json({ error: "no_active_code" }, 400);

  const meta = (row.meta || {}) as Record<string, string | undefined>;
  const questionnaireFlow = /^site-questionnaire:([0-9a-f-]{36}):([0-9a-f-]{36})$/i.exec(row.flow_id || "");
  const signupJourney = questionnaireFlow && meta.questionnaire_journey_id && meta.questionnaire_journey_hash
    ? meta.questionnaire_journey_id : null;
  const fullName =
    meta.fullName ||
    [meta.firstName, meta.lastName].filter(Boolean).join(" ") ||
    undefined;

  // Find user by email via admin.listUsers (paginated up to 50k users).
  // Older accounts sink past page 1 (created_at DESC), so a single-page lookup
  // locked existing users out of the OTP flow. Mirror auth-check-email pagination.
  let userId: string | null = null;
  let isNew = false;

  const PAGE_SIZE = 1000;
  const MAX_PAGES = 50;
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data: usersPage, error: listErr } = await (supabase.auth.admin as any)
        .listUsers({ page, perPage: PAGE_SIZE });
      if (listErr) {
        console.warn("[verify-inline-otp] listUsers page", page, "failed:", listErr.message);
        break;
      }
      const users = usersPage?.users ?? [];
      const match = users.find(
        (u: any) => (u.email || "").toLowerCase() === email,
      );
      if (match) { userId = match.id; break; }
      if (users.length < PAGE_SIZE) break;
    }
  } catch (e) {
    console.warn("[verify-inline-otp] listUsers failed:", (e as Error).message);
  }

  if (!userId) {
    const { data: created, error: createErr } = await supabase.auth.admin.createUser({
      email,
      email_confirm: true,
      ...(signupJourney ? { app_metadata: { questionnaire_signup_journey_id: signupJourney } } : {}),
      user_metadata: {
        ...(fullName ? { full_name: fullName } : {}),
        ...(meta.firstName ? { first_name: meta.firstName } : {}),
        ...(meta.lastName ? { last_name: meta.lastName } : {}),
        ...(meta.phone ? { phone: meta.phone } : {}),
      },
    });
    if (createErr || !created?.user) {
      // Could be race — try lookup again by pagination search
      console.warn("[verify-inline-otp] createUser error:", createErr?.message);
      return json({ error: "user_provision_failed" }, 500);
    }
    userId = created.user.id;
    isNew = true;
  } else {
    // Existing user — ensure email confirmed and merge metadata.
    try {
      await supabase.auth.admin.updateUserById(userId, {
        email_confirm: true,
        user_metadata: {
          ...(fullName ? { full_name: fullName } : {}),
          ...(meta.firstName ? { first_name: meta.firstName } : {}),
          ...(meta.lastName ? { last_name: meta.lastName } : {}),
          ...(meta.phone ? { phone: meta.phone } : {}),
        },
      });
    } catch (e) {
      console.warn("[verify-inline-otp] updateUserById failed:", (e as Error).message);
    }
  }

  // Upsert profile before minting a session so lead/payment code paths always
  // receive a complete identity. A consumed OTP may be retried by requesting a
  // fresh code; issuing a session without a profile creates a broken account.
  try {
    const profilePayload: Record<string, unknown> = {
      user_id: userId,
      email,
    };
    if (fullName) profilePayload.full_name = fullName;
    if (meta.firstName) profilePayload.first_name = meta.firstName;
    if (meta.lastName) profilePayload.last_name = meta.lastName;
    if (meta.phone) profilePayload.phone = meta.phone;

    const { error: profileError } = await supabase
      .from("profiles")
      .upsert(profilePayload, { onConflict: "user_id" });
    if (profileError) {
      console.error("[verify-inline-otp] profile upsert failed:", profileError.message);
      return json({ error: "profile_provision_failed" }, 500);
    }
  } catch (e) {
    console.error("[verify-inline-otp] profile upsert exception:", (e as Error).message);
    return json({ error: "profile_provision_failed" }, 500);
  }

  // Record before session minting. A new account carries the server-only signup
  // marker, so a fresh OTP after a downstream failure remains a new registration.
  if (signupJourney) {
    const { error: outcomeError } = await supabase.rpc("record_site_questionnaire_account_outcome", {
      p_journey_id: signupJourney, p_key_hash: meta.questionnaire_journey_hash, p_user_id: userId,
    });
    if (outcomeError) return json({ error: "questionnaire_attribution_failed" }, 500);
  }

  // Mint session token via generateLink — does NOT send an email.
  let tokenHash: string | null = null;
  try {
    const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
      type: "magiclink",
      email,
    });
    if (linkErr) {
      console.error("[verify-inline-otp] generateLink error:", linkErr);
      return json({ error: "session_mint_failed" }, 500);
    }
    tokenHash = (linkData?.properties as any)?.hashed_token || null;
  } catch (e) {
    console.error("[verify-inline-otp] generateLink exception:", (e as Error).message);
    return json({ error: "session_mint_failed" }, 500);
  }

  if (!tokenHash) return json({ error: "session_mint_failed" }, 500);

  // The durable context comes from the consumed code, never from this request.
  // Other login forms have no questionnaire flow and remain unchanged.
  if (questionnaireFlow) {
    const { error: confirmationError } = await supabase.rpc("record_site_questionnaire_confirmation", {
      p_page_id: questionnaireFlow[1], p_block_id: questionnaireFlow[2], p_user_id: userId,
    });
    if (confirmationError) {
      console.error("[verify-inline-otp] questionnaire confirmation failed:", confirmationError.code);
      return json({ error: "questionnaire_confirmation_failed" }, 500);
    }
  }

  return json({
    ok: true,
    token_hash: tokenHash,
    type: "magiclink",
    user_id: userId,
    is_new: isNew,
  });
})(req);
});
