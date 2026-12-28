import { supabase } from "@/integrations/supabase/client";
import { createAuthMutationFacade } from "./authMutationFacade";

/** Resolve lazily so there is no second client, initialization change, SDK method mutation or hidden bypass flag. */
export const authMutations = {
  mfaEnroll: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["mfaEnroll"]>) => createAuthMutationFacade(supabase.auth).mfaEnroll(...args),
  mfaVerify: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["mfaVerify"]>) => createAuthMutationFacade(supabase.auth).mfaVerify(...args),
  mfaUnenroll: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["mfaUnenroll"]>) => createAuthMutationFacade(supabase.auth).mfaUnenroll(...args),

  signInWithPassword: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["signInWithPassword"]>) => createAuthMutationFacade(supabase.auth).signInWithPassword(...args),
  signUp: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["signUp"]>) => createAuthMutationFacade(supabase.auth).signUp(...args),
  verifyOtp: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["verifyOtp"]>) => createAuthMutationFacade(supabase.auth).verifyOtp(...args),
  updateUser: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["updateUser"]>) => createAuthMutationFacade(supabase.auth).updateUser(...args),
  signOut: (...args: Parameters<ReturnType<typeof createAuthMutationFacade>["signOut"]>) => createAuthMutationFacade(supabase.auth).signOut(...args),
};
