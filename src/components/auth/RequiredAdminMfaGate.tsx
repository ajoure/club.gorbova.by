import { MfaRecoveryContext } from "./MfaRecoveryContext";
import { ReactNode, useEffect, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import { AdminMfaPanel } from "./AdminMfaPanel";
import { Button } from "@/components/ui/button";

// Runs before the RBAC-dependent voluntary gate: required aal1 sessions are
// deliberately unable to read the role and permission tables.
export function RequiredAdminMfaGate({ children }: { children: ReactNode }) {
  const { session, signOut } = useAuth();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ userId: string; allowed: boolean; failed: boolean; recovery?: boolean } | null>(null);
  const token = session?.access_token ?? "";
  const userId = session?.user?.id ?? "";
  useEffect(() => {
    if (!token) return;
    let active = true;
    const check = async () => {
      const { data, error } = await supabase.rpc("admin_mfa_status");
      const status = data as { allowed?: unknown; recovery?: unknown } | null;
      if (active) setResult({ userId, allowed: !error && status?.allowed === true, recovery: status?.recovery === true, failed: !!error || typeof status?.allowed !== "boolean" });
    };
    void check().catch(() => { if (active) setResult({ userId, allowed: false, failed: true }); });
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener("focus", refresh);
    const timer = setInterval(refresh, 30000);
    return () => { active = false; clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [token, userId, revision]);
  if (!result || result.userId !== userId) return <p role="status">Проверяем защиту входа…</p>;
  if (result.failed) return <div role="alert" className="space-y-3 p-4">Не удалось проверить защиту входа.
    <Button onClick={() => setRevision(value => value + 1)}>Повторить проверку</Button>
    <Button variant="outline" onClick={() => void signOut()}>Выйти</Button>
  </div>;
  if (!result.allowed) return <div className="mx-auto max-w-lg space-y-3 p-4">
    <p>Для административного доступа нужен код доверенного приложения. Новое приложение требует отдельного подтверждения ответственным за восстановление.</p>
    <AdminMfaPanel challengeOnly onVerified={() => setRevision(value => value + 1)} />
  </div>;
  return <MfaRecoveryContext.Provider value={result.recovery === true}>{result.recovery && <p role="status">Обязательность второго фактора отключена ответственным за восстановление.</p>}{children}</MfaRecoveryContext.Provider>;
}
