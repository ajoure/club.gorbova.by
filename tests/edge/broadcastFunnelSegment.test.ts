import { describe, expect, it, vi } from 'vitest';
import { resolveBroadcastFunnelBotIds, resolveBroadcastFunnelPreview, resolveBroadcastFunnelReachability } from '../../supabase/functions/_shared/broadcastFunnelSegment';

const id = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;
const bot = id(10001), otherBot = id(10002);
const segment = { version: 1, root: { id: 'group', kind: 'tag', tag: 'segment-a', negate: false } };
const recipient = (n: number, has_dialog = n % 2 === 0) => ({ profile_id: id(n), user_id: id(n + 1000), full_name: null, has_dialog });

function pagesDb(rows: ReturnType<typeof recipient>[], override?: (offset: number, page: any) => any) {
  return { rpc: vi.fn(async (_name: string, args: any) => {
    const page = { total: rows.length, available_count: rows.filter(row => row.has_dialog).length, recipients: rows.slice(args.p_offset, args.p_offset + args.p_limit) };
    return { data: override ? override(args.p_offset, page) : page, error: null };
  }) };
}

describe('canonical funnel reachability in broadcasts', () => {
  it('reads bounded pages and counts only same-bot dialogs', async () => {
    const rows = Array.from({ length: 205 }, (_, i) => recipient(i + 1));
    const db = pagesDb(rows);
    const result = await resolveBroadcastFunnelReachability(db, segment, [bot]);
    expect(result.total).toBe(205);
    expect(result.availableCount).toBe(102);
    expect(result.profileIdsByBot.get(bot)?.size).toBe(102);
    expect(db.rpc).toHaveBeenCalledTimes(2);
    expect(db.rpc.mock.calls.every(([name, args]) => name === 'telegram_funnel_audience_service' && args.p_limit === 200 && args.p_bot === bot)).toBe(true);
  });
  it('unions reachability across bots without counting a profile twice', async () => {
    const db = { rpc: vi.fn(async (_name, args) => ({ error: null, data: {
      total: 3, available_count: 2,
      recipients: [recipient(1, args.p_bot === bot), recipient(2, true), recipient(3, args.p_bot === otherBot)],
    } })) };
    const result = await resolveBroadcastFunnelReachability(db, segment, [bot, otherBot]);
    expect(result.availableCount).toBe(3);
    expect(result.profileIdsByBot.get(bot)?.has(id(3))).toBe(false);
    expect(result.profileIdsByBot.get(otherBot)?.has(id(1))).toBe(false);
  });
  it('rejects a changing snapshot, incomplete page and a lying availability count', async () => {
    const rows = Array.from({ length: 201 }, (_, i) => recipient(i + 1));
    await expect(resolveBroadcastFunnelReachability(pagesDb(rows, (offset, page) => ({ ...page, total: offset ? 202 : 201 })), segment, [bot])).rejects.toThrow('audience_changed');
    await expect(resolveBroadcastFunnelReachability(pagesDb(rows, (_offset, page) => ({ ...page, recipients: page.recipients.slice(0, 1) })), segment, [bot])).rejects.toThrow('audience_incomplete');
    await expect(resolveBroadcastFunnelReachability(pagesDb([recipient(1, false)], (_offset, page) => ({ ...page, available_count: 1 })), segment, [bot])).rejects.toThrow('audience_changed');
  });
  it('rejects invalid AST before RPC and never falls back to all profiles', async () => {
    const db = pagesDb([recipient(1)]);
    await expect(resolveBroadcastFunnelReachability(db, null, [bot])).rejects.toThrow('telegram_funnel_segment_');
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it('chooses the same primary default, and rejects inactive requested bots', async () => {
    const db = { from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ error: null, data: [{ id: otherBot, is_primary: false }, { id: bot, is_primary: true }] }) }) }) }) };
    expect(await resolveBroadcastFunnelBotIds(db, [])).toEqual([bot]);
    expect(await resolveBroadcastFunnelBotIds(db, [otherBot])).toEqual([otherBot]);
    await expect(resolveBroadcastFunnelBotIds(db, [id(99999)])).rejects.toThrow('bot_unavailable');
  });
});

function previewDb(guestCount = 1, ranges?: Array<{ rpc: string; start: number; end: number }>) {
  const profiles = [1, 2].map(n => ({ id: id(n), user_id: id(n + 1000), full_name: `Profile ${n}`, email: `${n}@example.invalid`, telegram_user_id: 100 + n, is_archived: false, status: 'active' }));
  const contacts = [...profiles.map(p => ({ profile_id: p.id, user_id: p.user_id, full_name: p.full_name, email: p.email, has_account: true, is_archived: false })),
    ...Array.from({ length: guestCount }, (_, i) => ({ profile_id: id(i + 3), user_id: null, full_name: 'Guest', email: `guest${i}@example.invalid`, has_account: false, is_archived: false }))];
  return {
    rpc: vi.fn((name: string, args: any) => {
      if (name === 'telegram_funnel_known_dialog') return Promise.resolve({ error: null, data: args.p_profile === id(1) });
      if (name === 'telegram_funnel_segment_matches') return Promise.resolve({ error: null, data: contacts.some(row => row.profile_id === args.p_profile) });
      if (name === 'telegram_funnel_audience_service') return Promise.resolve({ error: null, data: { total: guestCount + 2, available_count: 1, recipients: [recipient(1, true), recipient(2, false), ...Array.from({ length: guestCount }, (_, i) => ({ ...recipient(i + 3, false), user_id: null }))].slice(args.p_offset, args.p_offset + args.p_limit) } });
      const rows = name === 'resolve_broadcast_audience_user_ids_system' ? profiles.map(p => ({ user_id: p.user_id })) : contacts;
      return { order: () => ({ range: async (start: number, end: number) => { ranges?.push({ rpc: name, start, end }); return start > 0 && start >= rows.length ? { error: { code: 'PGRST103' }, data: null, count: rows.length } : { error: null, data: rows.slice(start, end + 1), count: rows.length }; } }) };
    }),
    from: (table: string) => ({ select: () => table === 'telegram_bots'
      ? { eq: () => ({ order: async () => ({ error: null, data: [{ id: bot, is_primary: true }] }) }) }
      : { in: async (_field: string, ids: string[]) => ({ error: null, data: profiles.filter(p => ids.includes(p.user_id)) }) } }),
  };
}

describe('preview segment intersection', () => {
  it('keeps canonical reference totals separate from deliverable channel counts', async () => {
    const result = await resolveBroadcastFunnelPreview(previewDb(), { funnel_segment: segment }, 0, 50, async ids => new Set(ids));
    expect(result).toMatchObject({ funnel_total: 3, funnel_available_count: 1, telegram_count: 1, email_count: 3, email_no_account_count: 1, total_count: 3 });
    const users = result.users as any[];
    expect(users.find(row => row.id === id(2)).has_telegram).toBe(false);
    expect(users.find(row => row.id === id(1)).has_telegram).toBe(true);
  });
  it('composes education eligibility after the segment without admitting guest contacts', async () => {
    const result = await resolveBroadcastFunnelPreview(previewDb(), { funnel_segment: segment, education: { lesson_id: id(99), status: 'lesson_completed' } }, 0, 50, async ids => new Set(ids.filter(value => value === id(1001))));
    expect(result).toMatchObject({ funnel_total: 3, funnel_available_count: 1, telegram_count: 1, email_count: 1, total_count: 1 });
  });
});


describe('large preview read concurrency', () => {
  it('collects every page with at most three in flight and preserves canonical counts', async () => {
    const rows = Array.from({ length: 12010 }, (_, i) => recipient(i + 1));
    const original = pagesDb(rows);
    let inFlight = 0, maximum = 0;
    const db = { rpc: vi.fn(async (name: string, args: any) => {
      inFlight++; maximum = Math.max(maximum, inFlight);
      try { await new Promise(resolve => setTimeout(resolve, args.p_offset % 600 === 200 ? 3 : 1)); return await original.rpc(name, args); }
      finally { inFlight--; }
    }) };
    const result = await resolveBroadcastFunnelReachability(db, segment, [bot], 3);
    expect(result.total).toBe(12010);
    expect(result.profileIds.size).toBe(12010);
    expect(result.availableCount).toBe(6005);
    expect(maximum).toBe(3);
    expect(db.rpc).toHaveBeenCalledTimes(61);
  });
  it.each([0, 1, 200, 201, 400])('preserves exact boundary %i', async count => {
    const db = pagesDb(Array.from({ length: count }, (_, i) => recipient(i + 1)));
    const result = await resolveBroadcastFunnelReachability(db, segment, [bot], 3);
    expect(result.total).toBe(count);
    expect(result.profileIds.size).toBe(count);
    expect(db.rpc).toHaveBeenCalledTimes(Math.max(1, Math.ceil(count / 200)));
  });
  it('fails closed when any concurrent page request fails', async () => {
    const db = pagesDb(Array.from({ length: 601 }, (_, i) => recipient(i + 1)));
    const wrapper = { rpc: async (name: string, args: any) => args.p_offset === 400
      ? { data: null, error: { code: '57014' } } : db.rpc(name, args) };
    await expect(resolveBroadcastFunnelReachability(wrapper, segment, [bot], 3)).rejects.toThrow('selection_timeout');
  });
  it('retains sequential reads for senders using the default mode', async () => {
    const db = pagesDb(Array.from({ length: 601 }, (_, i) => recipient(i + 1)));
    let active = 0, maximum = 0;
    const wrapper = { rpc: async (name: string, args: any) => {
      active++; maximum = Math.max(maximum, active);
      try { await Promise.resolve(); return await db.rpc(name, args); } finally { active--; }
    } };
    await resolveBroadcastFunnelReachability(wrapper, segment, [bot]);
    expect(maximum).toBe(1);
  });
  it('rejects duplicate or changing later pages in parallel mode', async () => {
    const rows = Array.from({ length: 601 }, (_, i) => recipient(i + 1));
    await expect(resolveBroadcastFunnelReachability(pagesDb(rows, (offset, page) => offset === 400 ? { ...page, available_count: page.available_count + 1 } : page), segment, [bot], 3)).rejects.toThrow('audience_changed');
    await expect(resolveBroadcastFunnelReachability(pagesDb(rows, (offset, page) => offset === 400 ? { ...page, recipients: [rows[0], ...page.recipients.slice(1)] } : page), segment, [bot], 3)).rejects.toThrow('audience_changed');
  });
});


it('reads contacts beyond the PostgREST cap without re-evaluating the segment every 200 rows', async () => {
  const ranges: Array<{ rpc: string; start: number; end: number }> = [];
  const db = previewDb(2101, ranges);
  const result = await resolveBroadcastFunnelPreview(db, { funnel_segment: segment }, 0, 1, async ids => new Set(ids));
  expect(result).toMatchObject({ funnel_total: 2103, email_count: 2103, total_count: 2103, telegram_count: 1, page_limit: 1 });
  expect((result.users as unknown[]).length).toBe(1);
  const contactPages = ranges.filter(row => row.rpc === 'resolve_broadcast_audience_contacts_system');
  expect(contactPages.map(row => row.start)).toEqual([0, 1000, 2000]);
  expect(contactPages.every(row => row.end - row.start + 1 === 1000)).toBe(true);
  expect(db.rpc.mock.calls.filter(([name]) => name === 'telegram_funnel_audience_service').length).toBe(2);
  expect(db.rpc.mock.calls.filter(([name]) => name === 'telegram_funnel_known_dialog').length).toBe(2);
});

it('fails closed if the large preview reference changes or its dialog RPC fails', async () => {
  const changed = previewDb(2101); let calls = 0;
  const original = changed.rpc;
  changed.rpc = vi.fn((name: string, args: any) => {
    const result = original(name, args);
    if (name !== 'telegram_funnel_audience_service' || ++calls === 1) return result;
    return Promise.resolve(result).then((value: any) => ({ ...value, data: { ...value.data, total: value.data.total + 1 } }));
  }) as typeof changed.rpc;
  await expect(resolveBroadcastFunnelPreview(changed, { funnel_segment: segment }, 0, 1, async ids => new Set(ids))).rejects.toThrow('audience_changed');
  const failed = previewDb(2101); const rpc = failed.rpc;
  failed.rpc = vi.fn((name: string, args: any) => name === 'telegram_funnel_known_dialog'
    ? Promise.resolve({ data: null, error: { code: 'unavailable' } }) : rpc(name, args)) as typeof failed.rpc;
  await expect(resolveBroadcastFunnelPreview(failed, { funnel_segment: segment }, 0, 1, async ids => new Set(ids))).rejects.toThrow('preview_unavailable');
});

it('does not admit a second profile of a selected user without canonical membership', async () => {
  const db = previewDb(2101); const from = db.from; const rpc = db.rpc;
  const shadow = { id: id(99999), user_id: id(1001), full_name: 'Shadow', email: 'shadow@example.invalid', telegram_user_id: 555, is_archived: false, status: 'active' };
  db.from = ((table: string) => table === 'profiles'
    ? { select: () => ({ in: async () => ({ error: null, data: [shadow, ...[1, 2].map(n => ({ id: id(n), user_id: id(n + 1000), full_name: `Profile ${n}`, email: `${n}@example.invalid`, telegram_user_id: 100 + n, is_archived: false, status: 'active' }))] }) }) }
    : from(table)) as typeof db.from;
  db.rpc = vi.fn((name: string, args: any) => name === 'telegram_funnel_known_dialog' && args.p_profile === shadow.id
    ? Promise.resolve({ error: null, data: true }) : rpc(name, args)) as typeof db.rpc;
  const result = await resolveBroadcastFunnelPreview(db, { funnel_segment: segment }, 0, 100, async ids => new Set(ids));
  expect(result).toMatchObject({ telegram_count: 1, total_count: 2103 });
  expect(db.rpc).toHaveBeenCalledWith('telegram_funnel_segment_matches', { p_profile: shadow.id, p_node: segment.root });
  expect((result.users as any[]).some(row => row.id === shadow.id)).toBe(false);
});

it('matches the exhaustive canonical preview for the same large fixture', async () => {
  const db = previewDb(2101); const from = db.from;
  db.from = ((table: string) => table === 'telegram_bots'
    ? { select: () => ({ eq: () => ({ order: async () => ({ error: null, data: [{ id: bot, is_primary: true }, { id: otherBot, is_primary: false }] }) }) }) }
    : from(table)) as typeof db.from;
  const fast = await resolveBroadcastFunnelPreview(db, { funnel_segment: segment, bot_ids: [bot] }, 1, 100, async ids => new Set(ids));
  const exhaustive = await resolveBroadcastFunnelPreview(db, { funnel_segment: segment, bot_ids: [bot, otherBot] }, 1, 100, async ids => new Set(ids));
  expect(fast).toEqual(exhaustive);
});
it('detects a lower transport cap instead of silently omitting later contacts', async () => {
  const db = previewDb(2101); const rpc = db.rpc;
  db.rpc = vi.fn((name: string, args: any, options?: any) => {
    const result = rpc(name, args);
    if (name !== 'resolve_broadcast_audience_contacts_system') return result;
    return { order: () => ({ range: async (start: number) => ({ data: Array.from({ length: 200 }, (_, i) => ({ profile_id: id(start + i + 1) })), error: null, count: 2103 }) }) };
  }) as typeof db.rpc;
  await expect(resolveBroadcastFunnelPreview(db, { funnel_segment: segment }, 0, 1, async ids => new Set(ids))).rejects.toThrow('audience_incomplete');
});
it('rejects large references beyond the same maximum that senders enforce', async () => {
  const db = previewDb(2101); const rpc = db.rpc;
  db.rpc = vi.fn((name: string, args: any) => name === 'telegram_funnel_audience_service'
    ? Promise.resolve({ error: null, data: { total: 1000201, available_count: 1, recipients: [recipient(1, true)] } }) : rpc(name, args)) as typeof db.rpc;
  await expect(resolveBroadcastFunnelPreview(db, { funnel_segment: segment }, 0, 1, async ids => new Set(ids))).rejects.toThrow('audience_too_large');
});

it.each([1000, 1001, 1500, 2000, 2103])('never requests an exact-count page past %i contacts', async count => {
  const ranges: Array<{ rpc: string; start: number; end: number }> = [];
  const db = previewDb(count - 2, ranges);
  const result = await resolveBroadcastFunnelPreview(db, { funnel_segment: segment }, 0, 1, async ids => new Set(ids));
  expect(result).toMatchObject({ email_count: count, total_count: count });
  expect(ranges.filter(row => row.rpc === 'resolve_broadcast_audience_contacts_system').every(row => row.start < count)).toBe(true);
});
