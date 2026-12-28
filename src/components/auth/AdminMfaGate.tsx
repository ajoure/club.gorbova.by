import { MfaRecoveryContext } from "./MfaRecoveryContext";
import { ReactNode, useContext, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { AdminMfaPanel } from "./AdminMfaPanel";

// Presentation only: these local claims never authorize a server operation.
// Session metadata avoids a role/network dependency for accounts without MFA.
function needsChallenge(session: ReturnType<typeof useAuth>["session"]): boolean {
  if (!session?.user.factors?.some(factor => factor.status === "verified" && factor.factor_type === "totp")) return false;
  try {
    const payload = session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload)).aal !== "aal2";
  } catch { return true; }
}

export function AdminMfaGate({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const recovery = useContext(MfaRecoveryContext);
  // A different identity starts a fresh subtree. Token refresh for the same
  // identity keeps forms/dialogs mounted unless it actually requires a code.
  return <IdentityGate key={session?.user.id} challenge={!recovery && needsChallenge(session)}>{children}</IdentityGate>;
}
function IdentityGate({ children, challenge }: { children: ReactNode; challenge: boolean }) {
  const [, recheck] = useState(0);
  if (challenge) return <div className="mx-auto max-w-lg p-4"><AdminMfaPanel challengeOnly onVerified={() => recheck(value => value + 1)} /></div>;
  return <>{children}</>;
}
