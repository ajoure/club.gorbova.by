/** SMTP marketing policy. Never log the recipient, token, URL, or rendered HTML. */
export class SuppressedBroadcastRecipient extends Error {
  constructor() { super('recipient_suppressed'); }
}
export class BroadcastEmailPolicyError extends Error {
  constructor() { super('email_policy_unavailable'); }
}

export function normalizeBroadcastEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(email)) throw new BroadcastEmailPolicyError();
  return email;
}

// Escape ILIKE metacharacters. The outer wildcards allow legacy whitespace;
// exact normalized comparison below prevents substring / plus-address matches.
function emailPattern(email: string): string {
  return `%${email.replace(/[\\%_]/g, '\\$&')}%`;
}

export async function isBroadcastEmailSuppressed(db: any, recipient: string): Promise<boolean> {
  const email = normalizeBroadcastEmail(recipient);
  for (const table of ['suppressed_emails', 'email_unsubscribe_tokens']) {
    let query = db.from(table).select('email').ilike('email', emailPattern(email));
    if (table === 'email_unsubscribe_tokens') query = query.not('used_at', 'is', null);
    const { data, error } = await query.limit(501);
    if (error || !Array.isArray(data) || data.length > 500) throw new BroadcastEmailPolicyError();
    if (data.some((row: { email: string }) => row.email.trim().toLowerCase() === email)) return true;
  }
  return false;
}

/** Paged preflight only. A second fresh check at the SMTP boundary is mandatory. */
export async function broadcastSuppressionSet(db: any): Promise<Set<string>> {
  const emails = new Set<string>();
  for (const table of ['suppressed_emails', 'email_unsubscribe_tokens']) {
    for (let offset = 0; ; offset += 1000) {
      let query = db.from(table).select('email').order('id');
      if (table === 'email_unsubscribe_tokens') query = query.not('used_at', 'is', null);
      const { data, error } = await query.range(offset, offset + 999);
      if (error || !Array.isArray(data) || offset >= 200_000) throw new BroadcastEmailPolicyError();
      for (const row of data) emails.add(row.email.trim().toLowerCase());
      if (data.length < 1000) break;
    }
  }
  return emails;
}

export async function assertBroadcastEmailAllowed(db: any, recipient: string): Promise<void> {
  if (await isBroadcastEmailSuppressed(db, recipient)) throw new SuppressedBroadcastRecipient();
}

export function isSmtpUnsubscribeToken(token: string): boolean {
  return /^smtp1_[A-Za-z0-9_-]{16,684}$/.test(token);
}

export function smtpUnsubscribeToken(storedToken: string): string {
  const binary = Array.from(new TextEncoder().encode(storedToken), x => String.fromCharCode(x)).join('');
  return 'smtp1_' + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function storedUnsubscribeToken(token: string): string {
  if (!isSmtpUnsubscribeToken(token)) return token;
  try {
    const value = token.slice(6).replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(value + '='.repeat((4 - value.length % 4) % 4));
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, x => x.charCodeAt(0)));
  } catch { throw new BroadcastEmailPolicyError(); }
}

export async function prepareBroadcastUnsubscribe(db: any, recipient: string, apiBase: string) {
  const email = normalizeBroadcastEmail(recipient);
  await assertBroadcastEmailAllowed(db, email);
  const base = new URL(apiBase);
  if (base.protocol !== 'https:' || base.username || base.password) throw new BroadcastEmailPolicyError();
  const { data: existing, error } = await db.from('email_unsubscribe_tokens')
    .select('token').eq('email', email).is('used_at', null).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw new BroadcastEmailPolicyError();
  let storedToken = existing?.token;
  // One row per email already exists in production. Preserve old links and used_at.
  // Concurrent senders may create only one row; always read the winning token.
  if (!storedToken) {
    const candidate = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join('');
    const { error: insertError } = await db.from('email_unsubscribe_tokens').upsert({ token: candidate, email }, { onConflict: 'email', ignoreDuplicates: true });
    if (insertError) throw new BroadcastEmailPolicyError();
    const { data: created, error: readError } = await db.from('email_unsubscribe_tokens').select('token,used_at').eq('email', email).maybeSingle();
    if (readError || !created?.token) throw new BroadcastEmailPolicyError();
    if (created.used_at) throw new SuppressedBroadcastRecipient();
    storedToken = created.token;
  }
  // Purpose wrapper distinguishes SMTP opt-out from unchanged legacy provider URLs.
  const token = smtpUnsubscribeToken(storedToken);
  const endpoint = new URL('/functions/v1/handle-email-unsubscribe', base);
  endpoint.searchParams.set('token', token);
  const oneClickUrl = endpoint.toString();
  const page = new URL('/email-unsubscribe.html', 'https://gorbova.by');
  page.hash = new URLSearchParams({ token }).toString();
  return { pageUrl: page.toString(), oneClickUrl };
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function appendBroadcastUnsubscribe(html: string, pageUrl: string): string {
  // This is appended AFTER analytics instrumentation, never tracked or tokenized.
  // A caller-supplied marker cannot disable the mandatory working link.
  const footer = `<div data-gorbova-smtp-unsubscribe="v1" style="padding:24px 12px;color:#64748b;font:13px Arial,sans-serif;text-align:center">Чтобы больше не получать массовые письма Gorbova.by, <a rel="noreferrer" href="${escapeAttribute(pageUrl)}">отпишитесь от рассылки</a>.</div>`;
  return /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, footer + '</body>')
    : /<\/html\s*>/i.test(html) ? html.replace(/<\/html\s*>/i, footer + '</html>') : html + footer;
}
