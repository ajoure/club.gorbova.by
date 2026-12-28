import type { AuthEmailRpcClient } from "./auth-email-policy.ts";

type AuthEmailUser = { id: string; email?: string; email_confirmed_at?: string | null };
export type AuthEmailUserClient = AuthEmailRpcClient & {
  auth: { admin: { listUsers(params: { page: number; perPage: number }):
    PromiseLike<{ data?: { users: AuthEmailUser[] } | null; error?: unknown }> } };
};

/**
 * Locate an auth user by email using admin API. Source of truth is auth.users.
 */
export async function findAuthUserByEmail(
  supabaseAdmin: AuthEmailUserClient,
  email: string,
): Promise<{ id: string; email: string; email_confirmed_at: string | null } | null> {
  const normalized = email.toLowerCase().trim();
  const PAGE_SIZE = 1000;
  const MAX_PAGES = 50;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: PAGE_SIZE });
    if (error) {
      throw new Error("Auth user lookup unavailable");
    }
    if (!Array.isArray(data?.users)) throw new Error("Auth user lookup unavailable");
    const users = data.users;
    const found = users.find((u) => (u.email || "").toLowerCase() === normalized);
    if (found) return { id: found.id, email: found.email || normalized, email_confirmed_at: found.email_confirmed_at ?? null };
    if (users.length < PAGE_SIZE) return null;
  }
  throw new Error("Auth user lookup incomplete");
}

export async function isPrivilegedAuthUser(supabase: AuthEmailRpcClient, userId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("has_role_v2", {
    _user_id: userId, _role_code: "super_admin",
  });
  if (error || typeof data !== "boolean") throw new Error("Auth role lookup unavailable");
  return data;
}
