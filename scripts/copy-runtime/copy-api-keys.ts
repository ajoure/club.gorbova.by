/** Copy-export adapter only; secrets remain in runtime memory. */
const COPY_URL = '__GORBOVA_COPY_API_URL__';
export function copyRuntimeEnv(name: string): string | undefined {
  const kind = name === 'SUPABASE_ANON_KEY' ? 'PUBLISHABLE' : name === 'SUPABASE_SERVICE_ROLE_KEY' ? 'SECRET' : null;
  if (!kind) return Deno.env.get(name);
  if (Deno.env.get('SUPABASE_URL') !== COPY_URL) throw new Error('copy_api_key_target_mismatch');
  const raw = Deno.env.get(`SUPABASE_${kind}_KEYS`);
  if (raw !== undefined) {
    // Malformed/missing default must fail closed, never silently revive legacy keys.
    let keys: unknown;
    try { keys = JSON.parse(raw); } catch { throw new Error('copy_api_key_config_invalid'); }
    const value = keys && typeof keys === 'object' && !Array.isArray(keys) ? (keys as Record<string, unknown>).default : undefined;
    if (typeof value !== 'string' || !(kind === 'SECRET' ? /^sb_secret_[A-Za-z0-9_-]+$/ : /^sb_publishable_[A-Za-z0-9_-]+$/).test(value) || value.length > 8192) throw new Error('copy_api_key_default_missing');
    return value;
  }
  return Deno.env.get(name); // Coexistence phase only; disabled keys stop working natively.
}
