import * as React from "npm:react@18.3.1";
import { renderAsync } from "npm:@react-email/components@0.0.22";
import { createClient } from "npm:@supabase/supabase-js@2.49.1";
import { RecoveryEmail } from "../_shared/email-templates/recovery.tsx";
import { SignupEmail } from "../_shared/email-templates/signup.tsx";
import { sendViaYandexSmtp } from "../_shared/yandex-smtp-sender.ts";

import { findAuthUserByEmail, isPrivilegedAuthUser } from "../_shared/auth-email-user.ts";
import { reserveAuthEmail, authEmailResponse, normalizeAuthEmail } from "../_shared/auth-email-policy.ts";
import { getClientIp } from "../_shared/inline-otp-crypto.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SITE_NAME = "Gorbova Club";
const ROOT_DOMAIN = "gorbova.by";
const SITE_URL = `https://club.${ROOT_DOMAIN}`;
const VERIFY_PROXY_PATH = "/auth-verify";
const FROM_EMAIL = "noreply@gorbova.by";
const SMTP_HOST = "smtp.yandex.ru";
const SMTP_PORT = 465;

interface AuthActionsRequest {
  action: "reset_password" | "confirm_signup";
  email: string;
}

/**
 * Resolve Yandex SMTP password. Priority:
 *   1. integration_instances(category=email, config.email=noreply@gorbova.by, status=connected)
 *   2. email_accounts.smtp_password
 *   3. env YANDEX_SMTP_PASSWORD
 */
async function getYandexPassword(supabase: any): Promise<string> {
  try {
    const { data: integrations } = await supabase
      .from("integration_instances")
      .select("config, config_secrets, status")
      .eq("category", "email");
    if (Array.isArray(integrations)) {
      for (const row of integrations) {
        const cfg = (row?.config || {}) as Record<string, unknown>;
        const secrets = (row?.config_secrets || {}) as Record<string, unknown>;
        const email = (cfg.email as string) || (cfg.from_email as string) || "";
        if (email !== FROM_EMAIL) continue;
        const pwd =
          (secrets.smtp_password as string) ||
          (secrets.password as string) ||
          (cfg.smtp_password as string) ||
          (cfg.password as string) ||
          "";
        if (pwd) return pwd;
      }
    }
  } catch (err) {
    console.warn("[auth-actions] integration_instances lookup failed:");
  }

  try {
    const { data: acc } = await supabase
      .from("email_accounts")
      .select("smtp_password")
      .eq("email", FROM_EMAIL)
      .maybeSingle();
    if (acc?.smtp_password) return acc.smtp_password;
  } catch (err) {
    console.warn("[auth-actions] email_accounts lookup failed:");
  }

  const envPwd = Deno.env.get("YANDEX_SMTP_PASSWORD") || "";
  if (envPwd) return envPwd;

  throw new Error("Yandex SMTP password is not configured");
}

type ClaimableProfile = {
  id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  full_name: string | null;
  phone: string | null;
  status: string | null;
  user_id: string | null;
};

async function findClaimableLegacyProfile(
  supabaseAdmin: any,
  email: string,
): Promise<ClaimableProfile | null> {
  const normalized = email.toLowerCase().trim();
  const { data, error } = await supabaseAdmin
    .from("profiles")
    .select("id, email, first_name, last_name, full_name, phone, status, user_id, created_at")
    .ilike("email", normalized)
    .is("user_id", null)
    .is("merged_to_profile_id", null)
    .in("status", ["active", "imported", "archived", "blocked"])
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) {
    console.error("[auth-actions] claimable profile lookup failed:");
    return null;
  }

  const rows = Array.isArray(data) ? data : [];
  const exactRows = rows.filter(
    (row: any) => String(row?.email || "").toLowerCase().trim() === normalized,
  );
  const candidates = exactRows.length ? exactRows : rows;
  const statusRank: Record<string, number> = { active: 0, imported: 1, archived: 2, blocked: 3 };
  candidates.sort((a: any, b: any) => {
    const ar = statusRank[String(a?.status || "")] ?? 99;
    const br = statusRank[String(b?.status || "")] ?? 99;
    if (ar !== br) return ar - br;
    return String(b?.created_at || "").localeCompare(String(a?.created_at || ""));
  });

  return (candidates[0] as ClaimableProfile | undefined) ?? null;
}

function rewriteHostToRoot(url: string): string {
  try {
    const u = new URL(url);
    u.protocol = "https:";
    u.host = new URL(SITE_URL).host;
    u.pathname = VERIFY_PROXY_PATH;
    return u.toString();
  } catch {
    return url;
  }
}

async function logEmail(
  supabase: any,
  params: { to: string; subject: string; html: string; text: string; source: string },
) {
  try {
    await supabase.from("email_logs").insert({
      direction: "outgoing",
      from_email: FROM_EMAIL,
      to_email: params.to,
      subject: params.subject,
      body_html: params.html,
      body_text: params.text || null,
      provider: "yandex_smtp",
      status: "sent",
      meta: { source: params.source },
    });
  } catch (err) {
    console.warn("[auth-actions] email_logs insert failed");
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (req.method !== "POST") return new Response(null, { status: 405, headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { action, email }: AuthActionsRequest = await req.json();
    const normalizedEmail = normalizeAuthEmail(email);
    if (!normalizedEmail) {
      return new Response(JSON.stringify({ error: "Invalid email" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (action !== "reset_password" && action !== "confirm_signup") {
      return new Response(JSON.stringify({ error: "Invalid action" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    // Reserve by normalized input BEFORE looking up an account or legacy profile.
    if (!await reserveAuthEmail(supabaseAdmin, normalizedEmail, getClientIp(req), supabaseServiceKey)) {
      return authEmailResponse(corsHeaders);
    }

    switch (action) {
      case "reset_password": {
        let authUser = await findAuthUserByEmail(supabaseAdmin, normalizedEmail);

        // Auto-provision auth account for legacy/archived/imported profiles:
        // profile exists with user_id IS NULL — there's no auth.users record yet,
        // so `generateLink(type=recovery)` would fail. Create the auth user first;
        // the handle_new_user trigger claims the legacy profile automatically,
        // then we send a normal recovery link so the user sets a real password.
        if (!authUser) {
          try {
            const importedProfile = await findClaimableLegacyProfile(supabaseAdmin, normalizedEmail);

            if (importedProfile?.id) {
              const randomPassword = crypto.randomUUID() + crypto.randomUUID();
              const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
                email: normalizedEmail,
                password: randomPassword,
                email_confirm: true,
                user_metadata: {
                  first_name: (importedProfile as any).first_name || undefined,
                  last_name: (importedProfile as any).last_name || undefined,
                  full_name: (importedProfile as any).full_name || undefined,
                  phone: (importedProfile as any).phone || undefined,
                  imported_claim: true,
                  legacy_profile_id: importedProfile.id,
                  legacy_status: importedProfile.status || undefined,
                },
              });
              if (createErr) {
                console.error("[auth-actions] createUser for legacy profile failed:");
              } else if (created?.user) {
                authUser = {
                  id: created.user.id,
                  email: created.user.email || normalizedEmail,
                  email_confirmed_at: created.user.email_confirmed_at ?? null,
                };
              }
            }
          } catch (provErr) {
            console.warn("[auth-actions] legacy-profile auto-provision failed:");
          }
        }

        // Privacy: still return success even if no profile exists at all.
        if (!authUser) {
          return authEmailResponse(corsHeaders);
        }

        // Recovery links grant account access too. Privileged accounts recover
        // through the owner-controlled process, never this public mail channel.
        if (await isPrivilegedAuthUser(supabaseAdmin, authUser.id)) return authEmailResponse(corsHeaders);

        // Admin-generated links bypass mail hooks; enforce policy before generation.
        // Hook attachment is managed outside this repository and is unverified.
        const { data: linkData, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
          type: "recovery",
          email: normalizedEmail,
          options: { redirectTo: `${SITE_URL}/auth?mode=reset` },
        });
        if (linkError || !linkData?.properties?.action_link) {
          console.error("[auth-actions] generateLink recovery failed:");
          return authEmailResponse(corsHeaders);
        }

        const confirmationUrl = rewriteHostToRoot(linkData.properties.action_link);
        const html = await renderAsync(
          React.createElement(RecoveryEmail, { siteName: SITE_NAME, confirmationUrl }),
        );
        const text = await renderAsync(
          React.createElement(RecoveryEmail, { siteName: SITE_NAME, confirmationUrl }),
          { plainText: true },
        );

        try {
          const password = await getYandexPassword(supabaseAdmin);
          await sendViaYandexSmtp({
            to: normalizedEmail,
            subject: "Восстановление пароля",
            html,
            text,
            fromName: SITE_NAME,
            fromEmail: FROM_EMAIL,
            smtpHost: SMTP_HOST,
            smtpPort: SMTP_PORT,
            username: FROM_EMAIL,
            password,
          });
          await logEmail(supabaseAdmin, {
            to: normalizedEmail,
            subject: "Восстановление пароля",
            html,
            text,
            source: "auth-actions:reset_password",
          });
        } catch (err) {
          console.error("[auth-actions] Yandex SMTP send failed:");
          return authEmailResponse(corsHeaders);
        }

        return authEmailResponse(corsHeaders);
      }

      case "confirm_signup": {
        const authUser = await findAuthUserByEmail(supabaseAdmin, normalizedEmail);
        if (!authUser) {
          // Privacy-safe: user does not exist. Return success without leaking info.
          return authEmailResponse(corsHeaders);
        }
        if (await isPrivilegedAuthUser(supabaseAdmin, authUser.id)) return authEmailResponse(corsHeaders);
        if (authUser.email_confirmed_at) {
          // Already confirmed — nothing to do.
          return authEmailResponse(corsHeaders);
        }

        const { data: linkData, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
          type: "signup",
          email: normalizedEmail,
          options: { redirectTo: `${SITE_URL}/auth?mode=confirmed` },
        });
        if (linkError || !linkData?.properties?.action_link) {
          console.error("[auth-actions] generateLink signup failed:");
          return authEmailResponse(corsHeaders);
        }
        const confirmationUrl = rewriteHostToRoot(linkData.properties.action_link);

        const html = await renderAsync(
          React.createElement(SignupEmail, {
            siteName: SITE_NAME,
            siteUrl: SITE_URL,
            recipient: normalizedEmail,
            confirmationUrl,
          }),
        );
        const text = await renderAsync(
          React.createElement(SignupEmail, {
            siteName: SITE_NAME,
            siteUrl: SITE_URL,
            recipient: normalizedEmail,
            confirmationUrl,
          }),
          { plainText: true },
        );

        try {
          const password = await getYandexPassword(supabaseAdmin);
          await sendViaYandexSmtp({
            to: normalizedEmail,
            subject: "Подтверждение почты",
            html,
            text,
            fromName: SITE_NAME,
            fromEmail: FROM_EMAIL,
            smtpHost: SMTP_HOST,
            smtpPort: SMTP_PORT,
            username: FROM_EMAIL,
            password,
          });
          await logEmail(supabaseAdmin, {
            to: normalizedEmail,
            subject: "Подтверждение почты",
            html,
            text,
            source: "auth-actions:confirm_signup",
          });
        } catch (err) {
          console.error("[auth-actions] Yandex SMTP send failed:");
          return authEmailResponse(corsHeaders);
        }

        return authEmailResponse(corsHeaders);
      }

      default:
        return new Response(JSON.stringify({ error: "Invalid action" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
    }
  } catch (error: any) {
    console.error("[auth-actions] unexpected error:");
    return authEmailResponse(corsHeaders);
  }
});
