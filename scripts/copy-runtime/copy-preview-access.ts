/** Build-time imported only by the copy deploy script. Never exposes a bypass to browsers. */
export const COPY_URL = '__GORBOVA_COPY_API_URL__';
const env = (name: string) => Deno.env.get(name);
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS' };
export function guardCopyHandler(handler: (req: Request, ...rest: any[]) => Response | Promise<Response>) {
  return (req: Request, ...rest: any[]) => {
    if (env('SUPABASE_URL') !== COPY_URL) throw new Error('copy_preview_target_mismatch');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const expected = env('SUPABASE_SERVICE_ROLE_KEY');
    const supplied = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    let mismatch = expected && expected.length === supplied.length ? 0 : 1;
    // Compare the existing server credential; decoding a caller-controlled role is insufficient.
    for (let i = 0; i < (expected?.length ?? 0); i++) mismatch |= expected!.charCodeAt(i) ^ (supplied.charCodeAt(i) || 0);
    if (mismatch || !expected) return Response.json({ error: 'copy_preview_closed', message: 'Копия закрыта до завершения проверки.' }, { status: 403, headers: cors });
    return handler(req, ...rest);
  };
}
