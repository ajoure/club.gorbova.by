/** Imported only into the copy deploy export; caller claims never authorize a request. */
export const COPY_URL = '__GORBOVA_COPY_API_URL__';
const env = (name: string) => Deno.env.get(name);
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS' };
async function verifiedServerCredential(supplied: string): Promise<boolean> {
  // These are candidate filters only. Native PostgREST still verifies the signature,
  // expiry and role. Equivalent existing service JWTs need not be byte-identical
  // to the Edge runtime's built-in credential.
  if (!supplied || supplied.length > 8192) return false;
  try {
    const secretKey = supplied.startsWith('sb_secret_');
    const parts = supplied.split('.');
    if (!secretKey && parts.length !== 3) return false;
    if (!secretKey) {
    const claims = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (claims.role !== 'service_role' || typeof claims.ref !== 'string'
      || COPY_URL !== `https://${claims.ref}.supabase.co`) return false;
    }
    const response = await fetch(`${COPY_URL}/rest/v1/profiles?select=id&limit=0`, {
      method: 'HEAD', redirect: 'error', cache: 'no-store',
      headers: secretKey ? { apikey: supplied } : { apikey: supplied, Authorization: `Bearer ${supplied}` },
      signal: AbortSignal.timeout(3000),
    });
    return response.status === 200 || response.status === 204;
  } catch { return false; }
}
// Deliberate default deny: no payment, broadcast, mail, Telegram or worker action
// is reachable, including with a service credential, in the published QA mode.
const qaReadFunctions = new Set(['public-product', 'public-product-by-slug', 'ai-access-status', 'generate-affirmation']);
const serverReadFunctions = new Set([...qaReadFunctions, 'mcp']);
const configOnlyFunctions = new Set(['send-invoice', 'generate-cover', 'call-transcribe-summarize', 'voice-note-transcribe-summarize']);
async function verifiedQaCredential(supplied: string): Promise<string | null> {
  const apikey = env('SUPABASE_ANON_KEY');
  if (!apikey || !supplied || supplied.length > 8192) return null;
  try {
    const parts = supplied.split('.');
    if (parts.length !== 3) return null;
    const claims = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    // Candidate filters are not authorization. Both native calls below must pass.
    if (claims.role !== 'authenticated' || claims.iss !== `${COPY_URL}/auth/v1`
      || typeof claims.sub !== 'string' || !/^[0-9a-f-]{36}$/.test(claims.sub)) return null;
    const headers = { apikey, Authorization: `Bearer ${supplied}` };
    const userResponse = await fetch(`${COPY_URL}/auth/v1/user`, {
      headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
    });
    if (userResponse.status !== 200 || (await userResponse.json()).id !== claims.sub) return null;
    const lease = await fetch(`${COPY_URL}/rest/v1/rpc/copy_preview_is_qa_user`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: claims.sub }), redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    return lease.status === 200 && await lease.json() === true ? claims.sub : null;
  } catch { return null; }
}
// These two mixed read/write handlers are NOT added to qaReadFunctions. Only
// this exact dispatcher can reach their separately fingerprinted read branches.
async function qaReadAction(req: Request, name: string): Promise<Record<string, string> | null> {
  if (req.method !== 'POST' || new URL(req.url).search ||
    req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    Number(req.headers.get('content-length') || '0') > 1024 || !req.body) return null;
  const reader = req.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0, timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void reader.cancel(); }, 3000);
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) { void reader.cancel(); return null; }
      chunks.push(value);
    }
    if (timedOut) return null;
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
    // At most two ASCII string properties. Deliberately reject escaped keys,
    // duplicate keys, nested objects and type coercion before JSON parsing.
    const match = text.match(/^\s*\{\s*"([A-Za-z_]+)"\s*:\s*"([A-Za-z0-9_-]+)"(?:\s*,\s*"([A-Za-z_]+)"\s*:\s*"([A-Za-z0-9_-]+)")?\s*\}\s*$/);
    if (!match || (match[3] && match[1] === match[3])) return null;
    const body = JSON.parse(text), keys = Object.keys(body).sort().join(',');
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    if (name === 'roles-admin') {
      if (body.action === 'list_catalog' && keys === 'action') return body;
      if (body.action === 'get_role_access' && keys === 'action,roleId' && uuid.test(body.roleId)) return body;
    }
    if (name === 'external-document-form' && ['owner_forms','owner_history'].includes(body.action) &&
      keys === 'action,package_template_id' && uuid.test(body.package_template_id)) return body;
    return null;
  } catch { return null; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}
export function guardCopyHandler(handler: (req: Request, ...rest: any[]) => Response | Promise<Response>, functionName = '__unbound__') {
  return async (req: Request, ...rest: any[]) => {
    if (env('SUPABASE_URL') !== COPY_URL) throw new Error('copy_preview_target_mismatch');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (functionName === 'roles-admin' || functionName === 'external-document-form') {
      const body = await qaReadAction(req, functionName);
      if (!body) return Response.json({error:'copy_qa_operation_disabled'}, {status:403,headers:cors});
      const supplied = req.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/)?.[1] ?? '';
      // Service credentials, client claims and body identities cannot replace
      // Native user verification and the current private QA lease.
      if (!await verifiedQaCredential(supplied)) return Response.json({error:'copy_preview_closed'}, {status:403,headers:cors});
      const headers = new Headers(req.headers);
      headers.delete('content-length'); headers.delete('content-encoding');
      // Original Native actor/permission/package/owner checks still execute.
      return handler(new Request(req.url,{method:'POST',headers,body:JSON.stringify(body)}), ...rest);
    }
    if ((!serverReadFunctions.has(functionName) && !configOnlyFunctions.has(functionName)) || (['mcp','public-product-by-slug','ai-access-status'].includes(functionName) && req.method !== 'GET')) {
      return Response.json({ error: 'copy_qa_operation_disabled', message: 'Платежи, отправки и фоновые операции отключены в QA-копии.' }, { status: 403, headers: cors });
    }
    const supplied = req.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/)?.[1] ?? '';
    const candidateApiKey = req.headers.get('apikey') ?? '';
    const server = await verifiedServerCredential(candidateApiKey.startsWith('sb_secret_') ? candidateApiKey : supplied);
    const qaUid = !server && (qaReadFunctions.has(functionName) || configOnlyFunctions.has(functionName)) ? await verifiedQaCredential(supplied) : null;
    if (!server && !qaUid) return Response.json({ error: 'copy_preview_closed', message: 'Доступ разрешён только временным QA-аккаунтам.' }, { status: 403, headers: cors });
    // Keep an explicit 503 for pending OpenAI/Resend adapters, without reaching
    // any original handler or sending anything if a key is configured later.
    if (configOnlyFunctions.has(functionName)) return Response.json({error:'provider_not_configured',reason:'copy_qa_outbound_disabled',message:'Медиа и отправка почты отключены до настройки и отдельной приёмки провайдера.'},{status:503,headers:cors});
    if (server) return handler(req, ...rest);
    if (functionName === 'public-product' || functionName === 'public-product-by-slug') {
      const requestedUid = new URL(req.url).searchParams.get('user_id');
      if (requestedUid && requestedUid !== qaUid) return Response.json({ error: 'copy_qa_foreign_user' }, { status: 403, headers: cors });
    }
    return handler(req, ...rest);
  };
}
