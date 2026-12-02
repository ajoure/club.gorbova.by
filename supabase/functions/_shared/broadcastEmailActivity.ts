export interface BroadcastEmailActivity { event: 'sent' | 'opened' | 'clicked'; campaign_id?: string }
export class BroadcastEmailActivityError extends Error {}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Positive recorded events only. Absence of tracking is never proof of non-reading. */
export function parseBroadcastEmailActivity(value: unknown): BroadcastEmailActivity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BroadcastEmailActivityError('email_activity_invalid');
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(k => !['event', 'campaign_id'].includes(k))
    || !['sent', 'opened', 'clicked'].includes(String(v.event))
    || typeof v.event !== 'string'
    || ('campaign_id' in v && (typeof v.campaign_id !== 'string' || !uuid.test(v.campaign_id)))) {
    throw new BroadcastEmailActivityError('email_activity_invalid');
  }
  return { event: v.event as BroadcastEmailActivity['event'], ...(v.campaign_id ? { campaign_id: v.campaign_id as string } : {}) };
}
/** The version RPC ships atomically with the matcher/resolvers. Never let old SQL ignore a new filter. */
export async function assertBroadcastEmailActivityReady(db: any, filters: object): Promise<void> {
  if (!Object.prototype.hasOwnProperty.call(filters, 'email_activity')) return;
  parseBroadcastEmailActivity((filters as Record<string, unknown>).email_activity);
  const { data, error } = await db.rpc('broadcast_email_activity_contract_version');
  if (error || data !== 1) throw new Error('email_activity_backend_unavailable');
}
