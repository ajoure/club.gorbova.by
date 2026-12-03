import { parseTelegramFunnelSegment, resolveTelegramFunnelAudience, TELEGRAM_FUNNEL_SEGMENT_LIMITS } from './telegram-funnel-segments.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface BroadcastFunnelReachability {
  total: number;
  availableCount: number;
  profileIds: Set<string>;
  profileIdsByBot: Map<string, Set<string>>;
}

/** Same active/default bot selection as the existing Telegram broadcaster. */
export async function resolveBroadcastFunnelBotIds(db: any, requested: unknown): Promise<string[]> {
  if (requested !== undefined && (!Array.isArray(requested) || requested.some(id => typeof id !== 'string' || !uuid.test(id)))) {
    throw new Error('broadcast_funnel_bot_invalid');
  }
  const { data: bots, error } = await db.from('telegram_bots').select('id, is_primary, created_at')
    .eq('status', 'active').order('created_at', { ascending: true });
  if (error || !bots?.length) throw new Error('broadcast_funnel_bot_unavailable');
  const ids = Array.isArray(requested) && requested.length ? [...new Set(requested)] : [(bots.find((bot: any) => bot.is_primary) || bots[0]).id];
  if (ids.some(id => !bots.some((bot: any) => bot.id === id))) throw new Error('broadcast_funnel_bot_unavailable');
  return ids;
}

/** Canonical funnel membership and same-bot reachability, without a second evaluator.
 * Any incomplete/changing page fails closed; no best-effort or full-base fallback.
 */
export async function resolveBroadcastFunnelReachability(db: any, input: unknown, botIds: string[], previewConcurrency = 1): Promise<BroadcastFunnelReachability> {
  const segment = parseTelegramFunnelSegment(input);
  if (!botIds.length || botIds.some(id => !uuid.test(id))) throw new Error('broadcast_funnel_bot_invalid');
  const profileIdsByBot = new Map<string, Set<string>>();
  let profileIds: Set<string> | undefined;
  let total: number | undefined;
  const availableIds = new Set<string>();
  for (const botId of [...new Set(botIds)]) {
    const seen = new Set<string>(), reachable = new Set<string>();
    let expectedAvailable: number | undefined;
    const readPage = (offset: number) => resolveTelegramFunnelAudience(db, segment, { botId, offset, limit: TELEGRAM_FUNNEL_SEGMENT_LIMITS.page, service: true });
    const acceptPage = (page: Awaited<ReturnType<typeof readPage>>, offset: number) => {
      if (total !== undefined && total !== page.total || expectedAvailable !== undefined && expectedAvailable !== page.available_count) throw new Error('broadcast_funnel_audience_changed');
      total = page.total;
      expectedAvailable = page.available_count;
      if (page.recipients.length !== Math.min(TELEGRAM_FUNNEL_SEGMENT_LIMITS.page, page.total - offset)) throw new Error('broadcast_funnel_audience_incomplete');
      for (const recipient of page.recipients) {
        if (seen.has(recipient.profile_id)) throw new Error('broadcast_funnel_audience_changed');
        seen.add(recipient.profile_id);
        if (recipient.has_dialog) reachable.add(recipient.profile_id);
      }
    };
    const first = await readPage(0);
    acceptPage(first, 0);
    const concurrency = Math.min(3, Math.max(1, Math.floor(previewConcurrency)));
    if (first.total > TELEGRAM_FUNNEL_SEGMENT_LIMITS.offset + TELEGRAM_FUNNEL_SEGMENT_LIMITS.page) throw new Error('broadcast_funnel_audience_too_large');
    for (let offset = TELEGRAM_FUNNEL_SEGMENT_LIMITS.page; offset < first.total; offset += TELEGRAM_FUNNEL_SEGMENT_LIMITS.page * concurrency) {
      const offsets = Array.from({ length: concurrency }, (_, index) => offset + index * TELEGRAM_FUNNEL_SEGMENT_LIMITS.page).filter(value => value < first.total);
      const pages = await Promise.all(offsets.map(readPage));
      // Validate in deterministic page order even when transport completes out of order.
      pages.forEach((page, index) => acceptPage(page, offsets[index]));
    }
    if (seen.size !== total || reachable.size !== expectedAvailable || profileIds && (profileIds.size !== seen.size || [...seen].some(id => !profileIds!.has(id)))) throw new Error('broadcast_funnel_audience_changed');
    profileIds = seen;
    profileIdsByBot.set(botId, reachable);
    for (const id of reachable) availableIds.add(id);
  }
  return { total: total ?? 0, availableCount: availableIds.size, profileIds: profileIds ?? new Set(), profileIdsByBot };
}

/** Preview-only read. SQL resolvers apply the segment before email deduplication. */
export async function resolveBroadcastFunnelPreview(db: any, filters: Record<string, unknown>, pageOffset: number, pageLimit: number,
  applyConditions: (userIds: string[]) => Promise<Set<string>>): Promise<Record<string, unknown>> {
  const parsedSegment = parseTelegramFunnelSegment(filters.funnel_segment);
  const botIds = await resolveBroadcastFunnelBotIds(db, filters.bot_ids);
  const reference = botIds.length === 1
    ? await resolveTelegramFunnelAudience(db, filters.funnel_segment, { botId: botIds[0], offset: 0, limit: 1, service: true }) : null;
  // The SQL contact/user resolvers already apply the canonical segment before deduplication.
  // A large single-bot preview needs its reference counts, not every non-deliverable profile.
  // Senders and multi-bot previews keep exhaustive canonical page validation above.
  if (reference && reference.total > TELEGRAM_FUNNEL_SEGMENT_LIMITS.offset + TELEGRAM_FUNNEL_SEGMENT_LIMITS.page) throw new Error('broadcast_funnel_audience_too_large');
  const largeSingleBot = reference !== null && reference.total > 2000;
  const reach: BroadcastFunnelReachability = largeSingleBot
    ? { total: reference.total, availableCount: reference.available_count, profileIds: new Set(), profileIdsByBot: new Map() }
    : await resolveBroadcastFunnelReachability(db, filters.funnel_segment, botIds, 3);
  const rpcFilters = { ...filters, __system_bypass: true };
  // PostgREST supports 1,000-row pages; do not re-evaluate the full segment for every 200 contacts.
  const contactPageSize = 1000;
  const users: Array<{ user_id: string }> = [], contacts: any[] = [];
  for (const [rpc, order, target] of [
    ['resolve_broadcast_audience_user_ids_system', 'user_id', users],
    ['resolve_broadcast_audience_contacts_system', 'profile_id', contacts],
  ] as const) {
    let expectedCount: number | undefined;
    const readPage = async (offset: number) => {
      const { data, error, count } = await db.rpc(rpc, { _filters: rpcFilters }, { count: 'exact' }).order(order).range(offset, offset + contactPageSize - 1);
      if (error || !Array.isArray(data) || !Number.isSafeInteger(count) || count < 0) throw new Error('broadcast_funnel_preview_unavailable');
      if (count > reach.total) throw new Error('broadcast_funnel_audience_changed');
      if (expectedCount !== undefined && expectedCount !== count) throw new Error('broadcast_funnel_audience_changed');
      expectedCount = count;
      if (data.length !== Math.min(contactPageSize, Math.max(0, count - offset))) throw new Error('broadcast_funnel_audience_incomplete');
      return data;
    };
    const first = await readPage(0);
    target.push(...first);
    if (first.length < contactPageSize) continue;
    let finished = false;
    for (let offset = contactPageSize; !finished; offset += contactPageSize * 3) {
      if (offset > TELEGRAM_FUNNEL_SEGMENT_LIMITS.offset) throw new Error('broadcast_funnel_audience_too_large');
      const offsets = [offset, offset + contactPageSize, offset + contactPageSize * 2].filter(value => value <= TELEGRAM_FUNNEL_SEGMENT_LIMITS.offset);
      const pages = await Promise.all(offsets.map(readPage));
      for (const page of pages) {
        if (finished && page.length) throw new Error('broadcast_funnel_audience_changed');
        target.push(...page);
        if (page.length < contactPageSize) finished = true;
      }
      if (!finished && offsets.length < 3) throw new Error('broadcast_funnel_audience_too_large');
    }
  }

  const hasConditions = filters.education !== undefined || filters.webinar_registration !== undefined;
  const eligibleUserIds = new Set<string>();
  const allUserIds = [...new Set<string>([...users.map(row => row.user_id), ...contacts.map(row => row.user_id)].filter(Boolean))];
  for (let offset = 0; offset < allUserIds.length; offset += 200) {
    const eligible = await applyConditions(allUserIds.slice(offset, offset + 200));
    for (const id of eligible) eligibleUserIds.add(id);
  }
  const profiles: any[] = [];
  const baseUserIds = [...new Set(users.map(row => row.user_id))].filter(id => eligibleUserIds.has(id));
  for (let offset = 0; offset < baseUserIds.length; offset += 200) {
    const { data, error } = await db.from('profiles')
      .select('id, user_id, full_name, email, telegram_username, telegram_user_id, is_archived, status')
      .in('user_id', baseUserIds.slice(offset, offset + 200));
    if (error || !Array.isArray(data)) throw new Error('broadcast_funnel_preview_unavailable');
    profiles.push(...data);
  }
  if (largeSingleBot) {
    // These profile IDs are canonical: the existing SQL resolver intersects the segment
    // before applying the legacy filters and email deduplication. No client evaluator.
    if (contacts.length > reference.total) throw new Error('broadcast_funnel_audience_changed');
    for (const contact of contacts) reach.profileIds.add(contact.profile_id);
    const candidates = profiles.filter(profile => profile.telegram_user_id);
    const botReach = new Set<string>();
    for (let offset = 0; offset < candidates.length; offset += 3) {
      const checked = await Promise.all(candidates.slice(offset, offset + 3).map(async profile => {
        const dialog = await db.rpc('telegram_funnel_known_dialog', { p_profile: profile.id, p_bot: botIds[0] });
        if (dialog.error || typeof dialog.data !== 'boolean') throw new Error('broadcast_funnel_preview_unavailable');
        if (!dialog.data) return null;
        // A user may own several profiles, or lack an email. Check any profile that was
        // not admitted by the canonical contact resolver using the existing SQL matcher.
        if (!reach.profileIds.has(profile.id)) {
          const membership = await db.rpc('telegram_funnel_segment_matches', { p_profile: profile.id, p_node: parsedSegment.root });
          if (membership.error || typeof membership.data !== 'boolean') throw new Error('broadcast_funnel_preview_unavailable');
          if (!membership.data) return null;
        }
        return profile.id as string;
      }));
      for (const id of checked) if (id) { reach.profileIds.add(id); botReach.add(id); }
    }
    if (botReach.size > reference.available_count) throw new Error('broadcast_funnel_audience_changed');
    reach.profileIdsByBot.set(botIds[0], botReach);
    const after = await resolveTelegramFunnelAudience(db, filters.funnel_segment, { botId: botIds[0], offset: 0, limit: 1, service: true });
    if (after.total !== reference.total || after.available_count !== reference.available_count) throw new Error('broadcast_funnel_audience_changed');
  }
  const reachable = new Set<string>();
  for (const ids of reach.profileIdsByBot.values()) for (const id of ids) reachable.add(id);
  const telegramProfiles = profiles.filter(profile => reach.profileIds.has(profile.id) && reachable.has(profile.id) && profile.telegram_user_id
    && (filters.include_archived === true || !(profile.is_archived || profile.status === 'archived')));
  const emailContacts = contacts.filter(contact => reach.profileIds.has(contact.profile_id)
    && (!hasConditions || contact.user_id && eligibleUserIds.has(contact.user_id)));
  const merged = new Map<string, any>();
  for (const row of emailContacts) merged.set(row.profile_id, {
    id: row.profile_id, full_name: row.full_name, email: row.email, telegram_username: row.telegram_username,
    has_telegram: false, has_email: true, has_account: row.has_account, is_archived: row.is_archived,
  });
  for (const row of telegramProfiles) merged.set(row.id, {
    ...(merged.get(row.id) || { id: row.id, full_name: row.full_name, email: row.email, telegram_username: row.telegram_username,
      has_email: false, has_account: true, is_archived: Boolean(row.is_archived || row.status === 'archived') }), has_telegram: true,
  });
  const audience = [...merged.values()].sort((a, b) => {
    if (a.full_name === null && b.full_name !== null) return 1;
    if (a.full_name !== null && b.full_name === null) return -1;
    return (a.full_name || '').localeCompare(b.full_name || '', 'ru') || a.id.localeCompare(b.id);
  });
  return {
    funnel_total: reach.total, funnel_available_count: reach.availableCount,
    telegram_count: new Set(telegramProfiles.map(profile => profile.user_id)).size,
    email_count: emailContacts.length,
    email_active_count: emailContacts.filter(contact => !contact.is_archived && contact.has_account).length,
    email_archived_count: emailContacts.filter(contact => contact.is_archived).length,
    email_no_account_count: emailContacts.filter(contact => !contact.has_account).length,
    total_count: audience.length, page_offset: pageOffset, page_limit: pageLimit,
    users: audience.slice(pageOffset, pageOffset + pageLimit),
  };
}
