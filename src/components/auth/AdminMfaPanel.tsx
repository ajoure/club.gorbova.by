import { authMutations } from "@/lib/appAuthMutations";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import { readMfa, removeMfa, verifyMfa } from "@/lib/adminMfa";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

// Secrets and OTPs live only in component memory. Never log errors from Auth:
// responses can carry sensitive fields. Switching identities unmounts this panel.
export function AdminMfaPanel({ challengeOnly = false, onVerified }: { challengeOnly?: boolean; onVerified?: () => void }) {
  const { user, signOut } = useAuth();
  return <MfaPanel key={user?.id} challengeOnly={challengeOnly} onVerified={onVerified} signOut={signOut} />;
}

function MfaPanel({ challengeOnly, onVerified, signOut }: { challengeOnly: boolean; onVerified?: () => void; signOut: () => Promise<void> }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<Awaited<ReturnType<typeof readMfa>> | null>(null);
  const [pending, setPending] = useState<{ id: string; qr: string; secret: string } | null>(null);
  const [factorId, setFactorId] = useState("");
  const [code, setCode] = useState("");
  const [requiresRecheck, setRequiresRecheck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const refresh = async () => {
    const next = await readMfa();
    if (!mounted.current) return;
    setState(next); setRequiresRecheck(false);
    setFactorId(current => next.factors.some(f => f.id === current) ? current : next.factors[0]?.id ?? "");
  };
  useEffect(() => {
    mounted.current = true;
    void refresh().catch(() => { if (mounted.current) setError("Не удалось проверить второй фактор. Повторите проверку."); });
    return () => { mounted.current = false; };
  }, []);
  const run = async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(""); setMessage("");
    try { await work(); }
    catch { if (mounted.current) setError("Операция не подтверждена. Проверьте код и время на устройстве; повторите проверку состояния перед новой попыткой."); }
    finally { inFlight.current = false; if (mounted.current) { setCode(""); setBusy(false); } }
  };
  const enroll = () => run(async () => {
    setRequiresRecheck(true);
    const result = await authMutations.mfaEnroll({ factorType: "totp", friendlyName: `Приложение ${new Date().toISOString()}`, issuer: "Буква закона" });
    if (result.error || result.data.type !== "totp") throw new Error("MFA_ENROLL_FAILED");
    if (mounted.current) setPending({ id: result.data.id, qr: result.data.totp.qr_code, secret: result.data.totp.secret });
  });
  const confirm = () => run(async () => {
    await verifyMfa(pending?.id ?? factorId, code);
    if (!mounted.current) return;
    setPending(null); setCode("");
    await refresh();
    await queryClient.invalidateQueries();
    if (mounted.current) { setMessage("Код подтверждён."); onVerified?.(); }
  });
  return <Card className="w-full min-w-0"><CardHeader><CardTitle>Второй фактор</CardTitle></CardHeader><CardContent className="space-y-4">
    <p>Используйте Google Authenticator или коды проверки в приложении Apple «Пароли».</p>
    {!challengeOnly && <p className="text-sm text-muted-foreground">Подключение добровольное. Сохраните независимый запасной фактор до включения обязательной защиты. Не передавайте ключ, QR и коды другим людям.</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {message && <p role="status">{message}</p>}
    {!state && !error && <p role="status">Проверяем факторы…</p>}
    {state && <>
      {!challengeOnly && <ul className="space-y-2">{(state.allFactors ?? state.factors).map((factor, index) => <li key={factor.id} className="flex flex-wrap items-center gap-2">
        <div className="min-w-0"><span>Приложение {index + 1} — {factor.status === "unverified" ? "не подтверждено" : "подтверждено"}</span><p className="text-xs text-muted-foreground">Идентификатор для внешнего подтверждения:</p><code className="block break-all text-xs">{factor.id}</code></div>
        <Button variant="outline" disabled={busy || state.aal !== "aal2"} onClick={() => {
          if (window.confirm("Удалить этот фактор? Убедитесь, что у вас остался запасной способ входа.")) void run(async () => { await removeMfa(factor.id); await refresh(); await queryClient.invalidateQueries(); });
        }}>Удалить</Button>
      </li>)}</ul>}
      {pending ? <div className="space-y-3">
        <p>Ключ показывается один раз. Подтвердите приложение до закрытия этого шага. Отсканируйте QR своим приложением или введите ключ вручную. Затем подтвердите код.</p>
        <img src={pending.qr.startsWith("data:image/") ? pending.qr : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pending.qr)}`} alt="QR для подключения приложения" className="w-56 max-w-full" />
        <p className="text-sm">Ключ для ручного ввода:</p><code className="block break-all select-all">{pending.secret}</code>
      </div> : <>
        {state.factors.length > 0 && (challengeOnly || state.aal !== "aal2") && <p>Введите код из подключённого приложения.</p>}
        {!challengeOnly && <Button disabled={busy || requiresRecheck || !!pending || state.factors.length > 0 && state.aal !== "aal2"} onClick={enroll}>Подключить приложение</Button>}
      </>}
      {(pending || (state.factors.length > 0 && (challengeOnly || state.aal !== "aal2"))) && <form className="space-y-3" onSubmit={event => { event.preventDefault(); void confirm(); }}>
        {!pending && state.factors.length > 1 && <label className="block">Приложение<select aria-label="Приложение" className="block w-full rounded border p-2 bg-background" value={factorId} onChange={event => setFactorId(event.target.value)}>{state.factors.map((factor, index) => <option key={factor.id} value={factor.id}>Приложение {index + 1}</option>)}</select></label>}
        <label className="block space-y-2"><span>Код из приложения</span><Input inputMode="numeric" autoComplete="one-time-code" value={code} maxLength={6} onChange={event => setCode(event.target.value.replace(/\D/g, ""))} /></label>
        <Button type="submit" disabled={busy || !/^\d{6}$/.test(code)}>Подтвердить код</Button>
      </form>}
      {!challengeOnly && state.factors.length > 0 && state.aal !== "aal2" && <p className="text-sm">Для удаления фактора сначала подтвердите код.</p>}
      {pending && <Button variant="outline" disabled={busy} onClick={() => { setPending(null); setCode(""); }}>Скрыть ключ</Button>}
      {challengeOnly && <p className="text-sm">Нет доступа к телефону? Используйте запасное приложение или обратитесь к ответственному за восстановление. Сброс пароля не заменяет второй фактор.</p>}
    </>}
    <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={busy} onClick={() => void run(refresh)}>Проверить состояние</Button>{challengeOnly && <Button variant="outline" disabled={busy} onClick={() => void signOut()}>Выйти</Button>}</div>
  </CardContent></Card>;
}
