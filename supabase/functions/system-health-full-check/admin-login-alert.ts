// A durable claim precedes every external call. Ambiguous requests are never replayed.
export type LoginAlert = {
 id: string; attempt_id: string; account_label: string; occurred_at: string;
 address: string; device: string; is_test: boolean; chat_id: string; bot_id: string;
};
type Outcome = 'sent' | 'rejected' | 'uncertain' | 'not_dispatched';
const clean = (s: string, limit: number) => s.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, limit);
export function loginAlertText(e: LoginAlert): string {
 const when = new Date(e.occurred_at).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', hour12: false });
 return `${e.is_test ? 'ПРОВЕРКА: уведомления о входе администратора' : 'Новый вход в аккаунт главного администратора'}\nАккаунт: ${clean(e.account_label, 250)}\nСоздание сессии (Минск): ${when}\nАдрес: ${clean(e.address, 100)}\nУстройство: ${clean(e.device, 800)}\n${e.is_test ? 'Это проверка доставки, реального нового входа нет.' : 'Если это не вы: откройте сайт напрямую, смените пароль и обратитесь к ответственному администратору для проверки и завершения посторонних сеансов.'}`;
}
export function deliveryOutcome(status: number, body: unknown): {outcome: Outcome; messageId: number | null; retryAfter?: number} {
 const b = body as {ok?: unknown; result?: {message_id?: unknown}; error_code?: unknown};
 if (status === 200 && b?.ok === true && Number.isSafeInteger(b.result?.message_id) && Number(b.result?.message_id)>0)
  return {outcome:'sent',messageId:Number(b.result!.message_id)};
 if ([400,401,403,404,429].includes(status) && b?.ok === false && b.error_code === status)
  return {outcome:'rejected',messageId:null,retryAfter:retryDelay(body)};
 return {outcome:'uncertain',messageId:null};
}
function retryDelay(body: unknown): number {
 const n = (body as {parameters?:{retry_after?:unknown}})?.parameters?.retry_after;
 return Number.isSafeInteger(n) && Number(n)>0 ? Math.min(Number(n),31_536_000) : 300;
}
// All database errors are reduced to a non-sensitive status; provider error bodies,
// credential-bearing URLs, recipient details and request payloads are never logged.
export async function dispatchAdminLoginAlerts(supabase: any, transport: typeof fetch = fetch): Promise<string> {
 for (let i=0;i<1;i++) {
  const claim = await supabase.rpc('claim_admin_login_alert_v1');
  if (claim.error) return 'claim_unavailable';
  if (claim.data?.blocked==='recipient_unavailable') return 'recipient_unavailable';
  const e = claim.data as LoginAlert | null;
  if (!e) return 'idle';
  let outcome: Outcome = 'not_dispatched'; let messageId: number | null = null; let retryAfter = 300;
  try {
   const bot = await supabase.from('telegram_bots').select('bot_token_encrypted').eq('id',e.bot_id).eq('status','active').maybeSingle();
   if (!bot.error && typeof bot.data?.bot_token_encrypted === 'string' && bot.data.bot_token_encrypted.length > 0) {
    const text = loginAlertText(e);
    // Set uncertainty before calling fetch, including network errors and timeouts.
    outcome='uncertain';
    const response = await transport(`https://api.telegram.org/bot${bot.data.bot_token_encrypted}/sendMessage`, {
     method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({chat_id:e.chat_id,text,link_preview_options:{is_disabled:true}}),
     signal:AbortSignal.timeout(3_000),redirect:'error',
    });
    const result = deliveryOutcome(response.status,await response.json().catch(()=>null));
    outcome=result.outcome; messageId=result.messageId; retryAfter=result.retryAfter ?? 300;
   }
  } catch { /* Retain the last known dispatch boundary. */ }
  const saved = await supabase.rpc('finish_admin_login_alert_v1', {
   event_id:e.id,claim_id:e.attempt_id,outcome,provider_message_id:messageId,retry_after_seconds:retryAfter,
  });
  if (saved.error || saved.data!==true) return 'receipt_unavailable';
  if (outcome==='uncertain') return 'uncertain';
 }
 return 'batch_complete';
}
