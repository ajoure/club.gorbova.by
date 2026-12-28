import { ReactNode, useEffect, useState } from "react";
import { useRbac } from "@/hooks/useRbac";
import { useAuth } from "@/contexts/AuthContext";
import { readMfa } from "@/lib/adminMfa";
import { AdminMfaPanel } from "./AdminMfaPanel";
import { Button } from "@/components/ui/button";

// Voluntary enrolment: accounts without factors keep their existing flow.
// This UI gate is not a claim of server-side enforcement.
export function AdminMfaGate({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const rbac = useRbac();
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ key: string; needsCode: boolean; error?: boolean } | null>(null);
  const key = session?.access_token ?? "";
  const isAdmin = rbac.hasAdminAccess;
  useEffect(() => {
    if (!isAdmin || !key) return;
    let active = true;
    void readMfa().then(result => { if (active) setState({ key, needsCode: result.factors.length > 0 && result.aal !== "aal2" }); })
      .catch(() => { if (active) setState({ key, needsCode: false, error: true }); });
    return () => { active = false; };
  }, [key, isAdmin, retry]);
  if (rbac.loading) return <p role="status">Проверяем доступ…</p>;
  if (!isAdmin) return <>{children}</>;
  if (!state || state.key !== key) return <p role="status">Проверяем второй фактор…</p>;
  if (state.error) return <div role="alert">Не удалось проверить второй фактор. <Button onClick={() => setRetry(value => value + 1)}>Повторить</Button></div>;
  if (state.needsCode) return <div className="mx-auto max-w-lg p-4"><AdminMfaPanel challengeOnly onVerified={() => setRetry(value => value + 1)} /></div>;
  return <>{children}</>;
}
