import { requestHasServiceRoleKey } from '../_shared/service-request-auth.ts';
import { dispatchPaidFulfillment } from '../_shared/paid-fulfillment-projections.ts';
export function createPaidFulfillmentWorker(deps: {
  serviceKey: string; db: () => any;
  dispatch?: typeof dispatchPaidFulfillment;
  verifyRealtimeCredential?: (candidate: string) => Promise<boolean>;
}) {
  return async (req: Request): Promise<Response> => {
    if (!requestHasServiceRoleKey(req, deps.serviceKey)) {
      const candidate = req.headers.get('x-bepaid-webhook-realtime-cron-secret')?.trim();
      let verified = false;
      if (candidate && deps.verifyRealtimeCredential) {
        try { verified = await deps.verifyRealtimeCredential(candidate) === true; } catch { verified = false; }
      }
      if (!verified) return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    if (req.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 });
    const db = deps.db();
    const { data, error } = await db.from('paid_fulfillment_intents').select('fulfillment_id').in('state', ['pending', 'rejected']).lt('attempts', 8).lte('next_attempt_at', new Date().toISOString()).order('created_at', { ascending: true }).limit(20);
    if (error || !Array.isArray(data)) return Response.json({ error: 'pending_read_failed' }, { status: 503 });
    let completed = 0, review = 0;
    for (const id of new Set<string>(data.map(row => row.fulfillment_id))) {
      try {
        const result = await (deps.dispatch || dispatchPaidFulfillment)(db, id);
        if (result.projection_status === 'completed') completed++; else review++;
      } catch { review++; }
    }
    return Response.json({ completed, review });
  };
}
