import { supabase } from "@/integrations/supabase/client";
import { authMutations } from "./appAuthMutations";

export async function readMfa() {
  const [factors, assurance] = await Promise.all([
  supabase.auth.mfa.listFactors(), supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
  ]);
  if (factors.error || assurance.error) throw new Error("MFA_UNAVAILABLE");
  return { allFactors: (factors.data.all ?? []).filter(factor => factor.factor_type === "totp"), factors: factors.data.totp, aal: assurance.data.currentLevel };
}

export async function verifyMfa(factorId: string, code: string) {
  if (!/^\d{6}$/.test(code)) throw new Error("MFA_CODE_FORMAT");
  const result = await authMutations.mfaVerify({ factorId, code });
  if (result.error) throw new Error("MFA_VERIFY_FAILED");
  return result.data;
}

export async function removeMfa(factorId: string) {
  const result = await authMutations.mfaUnenroll({ factorId });
  if (result.error) throw new Error("MFA_REMOVE_FAILED");
}
