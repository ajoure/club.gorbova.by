import { PAID_GETCOURSE_RELEASED } from './paid-fulfillment-release.ts';
import { executePaidProjection, type ProjectionHandlers } from '../grant-access-for-order/paid_projection.ts';
import { createPaidProjectionHandlers } from '../grant-access-for-order/paid_projection_bindings.ts';
export async function dispatchPaidFulfillment(db: any, operationId: string, handlers?: ProjectionHandlers) {
  if (!/^[0-9a-f-]{36}$/i.test(operationId)) throw new Error('projection_operation_invalid');
  const { data, error } = await db.from('paid_fulfillment_intents').select('id,stage,state').eq('fulfillment_id', operationId).order('created_at', { ascending: true });
  if (error || !Array.isArray(data)) throw new Error('projection_intents_read_failed');
  const results: Record<string, string> = {};
  if (!handlers && data.some(row => (row.stage !== 'getcourse' || PAID_GETCOURSE_RELEASED) && ['pending','rejected'].includes(row.state))) {
    const url = Deno.env.get('SUPABASE_URL'), serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) throw new Error('projection_runtime_missing');
    handlers = createPaidProjectionHandlers(db, { url, serviceKey, fetch });
  }
  for (const row of data) {
    if (row.stage === 'getcourse' && !PAID_GETCOURSE_RELEASED && ['pending','rejected'].includes(row.state)) {
      results[row.stage] = 'release_gated';
      continue; // Preserve durable state: no claim, finish, backfill or fake success.
    }
    results[row.stage] = ['pending','rejected'].includes(row.state) ? await executePaidProjection(db, row.id, handlers!) : row.state;
  }
  return { results, projection_status: Object.values(results).every(s => s === 'completed') ? 'completed' : 'pending_review' };
}
