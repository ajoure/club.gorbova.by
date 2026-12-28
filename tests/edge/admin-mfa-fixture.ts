import { withAdminMfaGate } from '../../supabase/functions/_shared/admin-mfa-gate';
// Handler unit fixtures have synthetic auth and no PostgREST server. Execute
// the real entry wrapper with an isolated allow response; denial/network
// failure behavior is exercised independently in adminMfaGate.test.ts.
export function withFixtureAdminMfaGate<T extends (request: Request, ...args: never[]) => Response | Promise<Response>>(handler: T): T {
  return withAdminMfaGate(handler, {
    env: name => name === 'SUPABASE_URL' ? 'https://mfa.example.invalid' : name === 'SUPABASE_ANON_KEY' ? 'synthetic-public-key' : undefined,
    fetch: (async () => Response.json({ allowed: true, required: false })) as typeof fetch,
  });
}
