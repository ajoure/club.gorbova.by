/** Human caller boundary, before service-role clients discard actor claims.
 * Every valid JWT is checked by PostgREST; no decoded claims authorize access.
 * Opaque cron/signature contracts continue into their existing authentication.
 */
type Handler = (request: Request, ...rest: unknown[]) => Response | Promise<Response>;
type Env = (key: string) => string | undefined;
export type MfaGateDependencies = { env: Env; fetch: typeof fetch };
const headers = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
export function withAdminMfaGate<T extends (request: Request, ...args: never[]) => Response | Promise<Response>>(handler: T, dependencies?: MfaGateDependencies): T {
  const wrapped: Handler = async (request, ...rest) => {
    if (request.method !== 'OPTIONS') {
      const authorization = request.headers.get('authorization');
      const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
      // JWT-shaped Bearers are the human and service JWT authentication surface.
      // Not a validation step: the RPC authenticates the unchanged signed token.
      if (token && token.split('.').length === 3) {
        const runtime = globalThis as typeof globalThis & { Deno?: { env: { get: Env } } };
        const env = dependencies?.env ?? ((name: string) => runtime.Deno?.env.get(name));
        const endpoint = env('SUPABASE_URL'); const apiKey = env('SUPABASE_ANON_KEY');
        if (!endpoint || !apiKey) return new Response('{"error":"MFA_CHECK_UNAVAILABLE"}', { status: 503, headers });
        try {
          const response = await (dependencies?.fetch ?? fetch)(`${endpoint.replace(/\/$/,'')}/rest/v1/rpc/admin_mfa_status`, {
            method: 'POST', headers: { authorization: authorization!, apikey: apiKey, 'content-type': 'application/json' },
            body: '{}', signal: AbortSignal.timeout(8000),
          });
          if (!response.ok) return new Response('{"error":"MFA_CHECK_UNAVAILABLE"}', { status: 503, headers });
          const status = await response.json();
          if (status?.allowed !== true) return new Response('{"error":"TRUSTED_MFA_REQUIRED"}', { status: 403, headers });
        } catch { return new Response('{"error":"MFA_CHECK_UNAVAILABLE"}', { status: 503, headers }); }
      }
    }
    return (handler as unknown as Handler)(request, ...rest);
  };
  return wrapped as unknown as T;
}
