import { expect, it, vi } from 'vitest';
import { listProviderSubscriptions } from '../../supabase/functions/_shared/list-provider-subscriptions';

it('reads beyond the PostgREST 1000 row cap, preserving the last redirecting row', async () => {
  const rows = Array.from({ length: 1507 }, (_, id) => ({ id, state: id === 1506 ? 'redirecting' : 'active' }));
  const ranges: number[][] = [];
  const db = { from: () => {
    const q: any = { select: () => q, eq: () => q, order: vi.fn(() => q), range: async (from: number, to: number) => {
      ranges.push([from, to]); return { data: rows.slice(from, to + 1), error: null };
    } }; return q;
  } };
  expect(await listProviderSubscriptions(db, 'bepaid', '*')).toEqual(rows);
  expect(ranges).toEqual([[0, 499], [500, 999], [1000, 1499], [1500, 1999]]);
});

it('fails closed on a later page error instead of returning a partial list', async () => {
  const db = { from: () => {
    const q: any = { select: () => q, eq: () => q, order: () => q,
      range: async (from: number) => from === 0 ? { data: Array(500).fill({}), error: null } : { data: null, error: Error('read') } };
    return q;
  } };
  await expect(listProviderSubscriptions(db, 'bepaid', '*')).rejects.toThrow('provider_subscriptions_read_failed');
});
