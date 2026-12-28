import { authMutations } from "@/lib/appAuthMutations";
import { createContext, useContext, useEffect, useRef, useState, ReactNode } from "react";
import { User, Session } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { clearImpersonationStorage, getReturnFence, hasStaleImpersonationState, type AuthLease } from "@/lib/impersonationStorage";
import { guardedAuthMutation } from "@/lib/guardedAuthMutation";
import { verifiedSessionBinding } from "@/lib/adminReturn";

type AppRole = "user" | "admin" | "superadmin" | "employee";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  role: AppRole;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>;
  signUp: (email: string, password: string, firstName: string, lastName: string, phone: string) => Promise<{ error: Error | null; data?: any }>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const latestSession = useRef<Session | null>(null);
  const [role, setRole] = useState<AppRole>("user");
  const [loading, setLoading] = useState(true);

  // Controlled effect: fetch role when user.id changes
  useEffect(() => {
    if (!user?.id) {
      setRole("user");
      return;
    }

    let cancelled = false;

    const fetchRole = async () => {
      try {
        const { data, error } = await supabase
          .from("user_roles_v2")
          .select("role_id, roles(code)")
          .eq("user_id", user.id);

        if (cancelled || error) return;

        if (data && data.length > 0) {
          const roleCodes = data.map((r: any) => r.roles?.code).filter(Boolean);
          if (roleCodes.includes("super_admin")) {
            setRole("superadmin");
            return;
          }
          if (roleCodes.includes("admin")) {
            setRole("admin");
            return;
          }
          if (roleCodes.includes("employee") || roleCodes.includes("admin_gost")) {
            setRole("employee");
            return;
          }
        }
        setRole("user");
      } catch {
        if (!cancelled) setRole("user");
      }
    };

    fetchRole();
    return () => { cancelled = true; };
  }, [user?.id, session?.access_token]);

  useEffect(() => {
    let isMounted = true;

    // Detect stored auth token synchronously — affects loading-state policy
    const hasStoredToken = (() => {
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith("sb-") && key.endsWith("-auth-token")) {
            return true;
          }
        }
      } catch { /* ignore */ }
      return false;
    })();

    // 1. Subscribe to auth state changes
    // RULE: No await, no DB calls, no RPC, no heavy side-effects inside listener.
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (_event, currentSession) => {
        if (!isMounted) return;

        if (import.meta.env.DEV) {
          console.info(`[AuthContext] onAuthStateChange: event=${_event}, hasSession=${!!currentSession}`);
        }

        latestSession.current = currentSession;
        setSession(currentSession);
        setUser(currentSession?.user ?? null);
        // Only flip loading off when we know what's going on:
        // - if a stored token exists, wait for getSession() (handled below)
        //   UNLESS this event already gave us a session
        if (!hasStoredToken || currentSession) {
          setLoading(false);
        }
      }
    );

    // 2. Check current session (one-time on mount)
    supabase.auth.getSession()
      .then(({ data: { session: existingSession } }) => {
        if (!isMounted) return;
        latestSession.current = existingSession;
        setSession(existingSession);
        setUser(existingSession?.user ?? null);
      })
      .catch((error) => {
        console.error("[AuthContext] getSession error:", error);
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });

    // Safety timeout — prevent infinite loading if auth init hangs.
    // Longer when a stored token exists (slow preview/HMR session restore).
    const safetyTimeout = setTimeout(() => {
      if (!isMounted) return;
      if (import.meta.env.DEV) {
        console.warn("[AuthContext] Safety timeout — forcing loading=false");
      }
      setLoading(false);
    }, hasStoredToken ? 8000 : 5000);

    return () => {
      isMounted = false;
      clearTimeout(safetyTimeout);
      subscription.unsubscribe();
    };
  }, []);

  const signIn = async (email: string, password: string) => {
    try { return await guardedAuthMutation("password-login", async lease => {
    const recovery = getReturnFence();
    // Clean stale impersonation state on normal login
    if (!recovery && hasStaleImpersonationState()) {
      clearImpersonationStorage(lease);
    }

    const { data, error } = await authMutations.signInWithPassword({
      email,
      password,
    }, lease);
    if (recovery && !error) {
      if (!lease || !data.session || !data.user || typeof data.session.expires_at !== "number" || data.session.expires_at * 1000 <= Date.now()) return { error: new Error("RETURN_LOGIN_UNVERIFIED") };
      const returnedBinding = await verifiedSessionBinding(supabase.auth, data.session, data.user.id);
      // A peer may have changed shared SDK storage before its event reaches this document.
      // This is a fresh public read, never a rescue of an expired returned credential.
      const actual = await supabase.auth.getSession();
      if (actual.error || !actual.data.session || actual.data.session.user.id !== data.user.id) return { error: new Error("RETURN_LOGIN_UNVERIFIED") };
      const actualBinding = await verifiedSessionBinding(supabase.auth, actual.data.session, data.user.id);
      if (returnedBinding !== actualBinding) return { error: new Error("RETURN_LOGIN_UNVERIFIED") };
      // Last public storage read follows ALL server-verification awaits. No new verification loop:
      // an intervening token/session change is recovery, even if its event has not arrived yet.
      const closing = await supabase.auth.getSession();
      if (closing.error || !closing.data.session || closing.data.session.user.id !== data.user.id
        || closing.data.session.access_token !== actual.data.session.access_token
        || latestSession.current?.user.id !== data.user.id || latestSession.current.access_token !== closing.data.session.access_token
        || getReturnFence()?.operationId !== recovery.operationId || getReturnFence()?.phase !== "manual") return { error: new Error("RETURN_LOGIN_UNVERIFIED") };
      // Explicit manual credentials replaced the old session under the same origin lock.
      // This is normal login, never a claimed successful restoration of the old backup.
      clearImpersonationStorage(lease);
    }
    return { error };
    }); } catch { return { error: new Error("RETURN_RECOVERY_REQUIRED") }; }
  };

  const signUp = async (email: string, password: string, firstName: string, lastName: string, phone: string, lease?: AuthLease) => {
    const redirectUrl = `${window.location.origin}/`;

    // Carry any captured referral code into auth user_metadata so attribution
    // survives cross-browser email confirmation (localStorage would be lost).
    let referralMetadata: { referral_code?: string; referral_captured_at?: string } = {};
    try {
      const raw = localStorage.getItem("gorbova_referral_code");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.code && parsed?.capturedAt) {
          referralMetadata = { referral_code: String(parsed.code), referral_captured_at: String(parsed.capturedAt) };
        }
      }
    } catch { /* ignore malformed capture */ }

    const { data, error } = await authMutations.signUp({
      email,
      password,
      options: {
        emailRedirectTo: redirectUrl,
        data: {
          first_name: firstName,
          last_name: lastName,
          full_name: `${firstName} ${lastName}`.trim(),
          phone: phone,
          ...referralMetadata,
        },
      },
    }, lease);

    if (data?.user && !data?.session && data?.user?.identities?.length === 0) {
      return { 
        error: { message: "User already registered" } as Error,
        data: null 
      };
    }

    // Reliable-delivery follow-up: Supabase's built-in signup email uses the
    // default sender (no wired auth-send-email hook at project level), which
    // caused mass "письмо не приходит" incidents. Re-send the confirmation via
    // our Yandex-SMTP-backed auth-actions edge function so delivery is
    // guaranteed even if the built-in mail is throttled or dropped.
    if (data?.user && !data?.session && !error) {
      try {
        await supabase.functions.invoke("auth-actions", {
          body: { action: "confirm_signup", email: email.trim().toLowerCase() },
        });
      } catch (hookErr) {
        console.warn("[signUp] auth-actions confirm_signup follow-up failed:", hookErr);
      }
    }

    return { error, data };
  };

  const signOut = async () => {
    return guardedAuthMutation("other", async lease => {
    // Always clear impersonation state on signOut
    clearImpersonationStorage(lease);
    await authMutations.signOut(undefined, lease);
    setUser(null);
    latestSession.current = null;
    setSession(null);
    setRole("user");
    });
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        role,
        loading,
        signIn,
        signUp: (email, password, firstName, lastName, phone) => guardedAuthMutation("other", lease => signUp(email, password, firstName, lastName, phone, lease)),
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
