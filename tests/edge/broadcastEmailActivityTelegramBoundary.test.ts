import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

// Execute the sender's actual profile-query branch, not a copied implementation.
// No request handler, queue, sender or provider is invoked by this harness.
const source = readFileSync('supabase/functions/telegram-mass-broadcast/index.ts', 'utf8');
const branch = source.slice(source.indexOf('// Build user query (include telegram_link_bot_id'), source.indexOf('    if (!allProfiles?.length)'));
const compiled = ts.transpileModule(branch, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const fetchProfiles = new AsyncFunction('supabase', 'hasFunnelSegment', 'hasEmailActivity', 'allowedUserIds', compiled + '\nreturn allProfiles;') as (db: unknown, funnel: boolean, email: boolean, allowed: Set<string>) => Promise<Array<{ user_id: string }>>;

function fixture(fail = false) {
  const rows = Array.from({ length: 20_001 }, (_, index) => ({ user_id: `user-${index}`, telegram_user_id: index + 1 }));
  const scopedQueries: string[][] = [];
  const globalLimit = vi.fn(async (limit: number) => ({ data: rows.slice(0, limit) }));
  const from = vi.fn(() => ({ select: () => ({
    in: (_column: string, ids: string[]) => ({ not: async () => {
      scopedQueries.push(ids);
      return fail ? { data: null, error: { message: 'unavailable' } } : { data: rows.filter(row => ids.includes(row.user_id)), error: null };
    } }),
    not: () => ({ limit: globalLimit }),
  }) }));
  return { db: { from }, scopedQueries, globalLimit };
}

describe('Telegram email-activity profile selection beyond global cap', () => {
  it('fetches all selected profiles in bounded exact-ID batches, including IDs after 10,000', async () => {
    const f = fixture();
    const selected = new Set(Array.from({ length: 401 }, (_, n) => `user-${15_000 + n}`));
    const profiles = await fetchProfiles(f.db, false, true, selected);
    expect(new Set(profiles.map(row => row.user_id))).toEqual(selected);
    expect(profiles).toContainEqual({ user_id: 'user-15400', telegram_user_id: 15_401 });
    expect(f.scopedQueries.map(ids => ids.length)).toEqual([200, 200, 1]);
    expect(f.globalLimit).not.toHaveBeenCalled();
  });
  it('never falls back to a global list for an empty or failed exact audience', async () => {
    const empty = fixture();
    expect(await fetchProfiles(empty.db, false, true, new Set())).toEqual([]);
    expect(empty.db.from).not.toHaveBeenCalled();
    const failed = fixture(true);
    await expect(fetchProfiles(failed.db, false, true, new Set(['user-15000']))).rejects.toThrow('segment_profiles_unavailable');
    expect(failed.globalLimit).not.toHaveBeenCalled();
  });
  it('preserves the prior legacy query branch when no new positive filter is active', async () => {
    const f = fixture();
    expect(await fetchProfiles(f.db, false, false, new Set())).toHaveLength(10_000);
    expect(f.globalLimit).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(f.scopedQueries).toEqual([]);
  });
});
