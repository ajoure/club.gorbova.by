import { requestToken } from './request-token.ts';
import { isSmtpUnsubscribeToken, storedUnsubscribeToken, normalizeBroadcastEmail, isBroadcastEmailSuppressed } from './unsubscribePolicy.ts';

type Dependencies = {
  db: any;
  corsHeaders: Record<string, string>;
  providerState?: (recipient: string) => Promise<{ subscribed?: boolean }>;
  providerUnsubscribe?: (recipient: string) => Promise<{ subscribed?: boolean }>;
};

/** Anonymous token endpoint. GET never changes state. No response echoes email or token. */
export async function handleUnsubscribeRequest(req: Request, deps: Dependencies): Promise<Response> {
  const headers = { ...deps.corsHeaders, 'Cache-Control': 'no-store, max-age=0', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
  const respond = (data: Record<string, unknown>, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...headers, 'Content-Type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { headers });
  if (!['GET', 'POST'].includes(req.method)) return respond({ error: 'method_not_allowed' }, 405);
  try {
    const token = await requestToken(req);
    if (!token || token.length > 1024) return respond({ error: 'invalid_token' }, 400);
    const storedToken = storedUnsubscribeToken(token);
    const { data: record, error } = await deps.db.from('email_unsubscribe_tokens').select('email,used_at').eq('token', storedToken).maybeSingle();
    if (error) return respond({ error: 'unsubscribe_unavailable' }, 503);
    if (!record) return respond({ error: 'invalid_token' }, 404);
    const recipient = normalizeBroadcastEmail(record.email);
    const smtp = isSmtpUnsubscribeToken(token);
    if (req.method === 'GET') {
      if (record.used_at || (smtp && await isBroadcastEmailSuppressed(deps.db, recipient))) return respond({ valid: false, reason: 'already_unsubscribed' });
      if (!smtp) {
        if (!deps.providerState) return respond({ error: 'unsubscribe_unavailable' }, 503);
        if ((await deps.providerState(recipient)).subscribed === false) return respond({ valid: false, reason: 'already_unsubscribed' });
      }
      return respond({ valid: true });
    }
    // Local safety barrier FIRST. Keep existing bounce/complaint reasons intact.
    const { error: suppressionError } = await deps.db.from('suppressed_emails').upsert(
      { email: recipient, reason: 'unsubscribe', metadata: { source: 'recipient_unsubscribe' } },
      { onConflict: 'email', ignoreDuplicates: true },
    );
    if (suppressionError) return respond({ error: 'unsubscribe_unavailable' }, 503);
    // Legacy links retain provider behavior; SMTP-only tokens do not affect transactional mail.
    if (!smtp && !record.used_at) {
      if (!deps.providerUnsubscribe || (await deps.providerUnsubscribe(recipient)).subscribed !== false) return respond({ error: 'unsubscribe_unavailable' }, 503);
    }
    if (!smtp && !record.used_at) {
      const { error: stampError } = await deps.db.from('email_unsubscribe_tokens').update({ used_at: new Date().toISOString() }).eq('token', storedToken).is('used_at', null);
      if (stampError) return respond({ error: 'unsubscribe_unavailable' }, 503);
    }
    return respond({ success: true }); // replay is idempotent
  } catch {
    return respond({ error: 'unsubscribe_unavailable' }, 503);
  }
}
