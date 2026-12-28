import { withAdminMfaGate } from '../../supabase/functions/_shared/admin-mfa-gate.ts';
// Handler contract fixtures keep their original synthetic callers and effects;
// the real entry wrapper uses an isolated PostgREST allow response here.
export const withFixtureAdminMfaGate = handler => withAdminMfaGate(handler, {
  env: name => name === 'SUPABASE_URL' ? 'https://mfa.example.invalid' : name === 'SUPABASE_ANON_KEY' ? 'synthetic-public-key' : undefined,
  fetch: async () => Response.json({ allowed: true, required: false }),
});
