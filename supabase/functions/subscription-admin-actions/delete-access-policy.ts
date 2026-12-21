// A delete removes one source, not a customer's other commercial sources.
export function siblingCoversTelegramAccess(deleted: any, sibling: any, now = Date.now()): boolean {
  const product = (s: any) => Array.isArray(s.products_v2) ? s.products_v2[0] : s.products_v2;
  const club = product(deleted)?.telegram_club_id;
  return !!club && sibling.id !== deleted.id && sibling.user_id === deleted.user_id
    && ['active', 'trial'].includes(sibling.status) && product(sibling)?.telegram_club_id === club
    && Number.isFinite(Date.parse(sibling.access_start_at)) && Date.parse(sibling.access_start_at) <= now
    && (sibling.access_end_at == null || Date.parse(sibling.access_end_at) > now);
}
export async function deletionKeepsTelegramAccess(db: any, deleted: any): Promise<boolean> {
  if (!deleted.products_v2?.telegram_club_id) return false;
  const { data, error } = await db.from('subscriptions_v2')
    .select('id,user_id,status,access_start_at,access_end_at,products_v2(telegram_club_id)')
    .eq('user_id', deleted.user_id).in('status', ['active', 'trial']).neq('id', deleted.id);
  if (error) throw new Error('delete_remaining_access_lookup_failed');
  return (data || []).some((s: any) => siblingCoversTelegramAccess(deleted, s));
}
