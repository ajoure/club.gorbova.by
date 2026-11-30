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
    const parts = supplied.split('.');
    if (parts.length !== 3) return false;
    const claims = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (claims.role !== 'service_role' || typeof claims.ref !== 'string'
      || COPY_URL !== `https://${claims.ref}.supabase.co`) return false;
    const response = await fetch(`${COPY_URL}/rest/v1/profiles?select=id&limit=0`, {
      method: 'HEAD', redirect: 'error', cache: 'no-store',
      headers: { apikey: supplied, Authorization: `Bearer ${supplied}` },
      signal: AbortSignal.timeout(3000),
    });
    return response.status === 200 || response.status === 204;
  } catch { return false; }
}
export function guardCopyHandler(handler: (req: Request, ...rest: any[]) => Response | Promise<Response>) {
  return async (req: Request, ...rest: any[]) => {
    if (env('SUPABASE_URL') !== COPY_URL) throw new Error('copy_preview_target_mismatch');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const supplied = req.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/)?.[1] ?? '';
    if (!await verifiedServerCredential(supplied)) return Response.json({ error: 'copy_preview_closed', message: 'Копия закрыта до завершения проверки.' }, { status: 403, headers: cors });
    return handler(req, ...rest);
  };
}
