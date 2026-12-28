export type AuthEmailRpcClient = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data?: unknown; error?: unknown }>;
};

// Reuse the service-only atomic counter, without creating/revoking inline OTPs.
// Keys are HMACs so the shared counter table contains no raw email or IP.
export function normalizeAuthEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function authEmailResponse(headers: Record<string, string>): Response {
  return new Response(JSON.stringify({ success: true }), {
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

async function bucketKey(kind: string, value: string, secret: string): Promise<string> {
  if (!secret) throw new Error("Auth email policy unavailable");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, enc.encode(`auth-email:v1:${kind}:${value}`));
  return `auth-email:v1:${kind}:` + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export async function reserveAuthEmail(
  supabase: AuthEmailRpcClient, email: string, ip: string | null, secret: string,
): Promise<boolean> {
  const normalized = normalizeAuthEmail(email);
  if (!normalized) return false;
  const hit = async (kind: string, value: string, seconds: number, max: number) => {
    const { data, error } = await supabase.rpc("rr_public_rate_limit_hit", {
      _key: await bucketKey(kind, value, secret), _window_seconds: seconds, _max: max,
    });
    if (error || typeof data !== "boolean") throw new Error("Auth email limiter unavailable");
    return data;
  };
  // Burst windows run FIRST: an exhausted IP cannot consume account slots.
  // The hourly ceilings include one boundary burst (26/account, 130/IP).
  // This avoids stacking an hour lockout on top of the five-minute windows.
  // rr_public_rate_limit_hit never slides window_started_at on denied hits.
  if (ip && !await hit("ip-burst", ip, 300, 10)) return false;
  if (!await hit("account-burst", normalized, 300, 2)) return false;
  if (!await hit("account-hour", normalized, 3600, 26)) return false;
  if (ip && !await hit("ip-hour", ip, 3600, 130)) return false;
  return true;
}
