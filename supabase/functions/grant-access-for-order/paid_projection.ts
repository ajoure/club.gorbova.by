export type ProjectionStage = 'telegram' | 'getcourse' | 'secondary' | 'documents' | 'notification';
export type ProjectionOutcome = 'completed' | 'rejected' | 'unknown';
type Rpc = { rpc(name: string, args: Record<string, unknown>): PromiseLike<{data: unknown; error: unknown}> };
export type ProjectionHandlers = Record<ProjectionStage,
  (payload: Record<string, unknown>, intentId: string) => Promise<ProjectionOutcome>>;
const stages = new Set(['telegram','getcourse','secondary','documents','notification']);

/** Payload is loaded from the committed outbox claim, never from request JSON. */
export async function executePaidProjection(
  db: Rpc, intentId: string, handlers: ProjectionHandlers,
  token = crypto.randomUUID(),
): Promise<'not_claimed' | ProjectionOutcome> {
  const claimed = await db.rpc('claim_paid_fulfillment_intent', {p_intent_id:intentId,p_token:token});
  if (claimed.error) throw new Error('paid_projection_claim_uncertain');
  const row = claimed.data as {claimed?:boolean;id?:string;stage?:string;payload?:unknown;claim_token?:string} | null;
  if (!row?.claimed) return 'not_claimed';
  // Bad durable data must never reach an arbitrary handler. Leave the claim
  // processing for explicit review rather than silently authorizing a retry.
  if (row.id !== intentId || row.claim_token !== token || !stages.has(row.stage || '') ||
      !row.payload || typeof row.payload !== 'object' || Array.isArray(row.payload))
    throw new Error('paid_projection_claim_invalid');
  let outcome: ProjectionOutcome = 'unknown';
  try {
    const result = await handlers[row.stage as ProjectionStage](row.payload as Record<string,unknown>,intentId);
    if (['completed','rejected','unknown'].includes(result)) outcome=result;
  } catch {
    // Transport failure may follow provider acceptance. No automatic replay.
    outcome='unknown';
  }
  const finished = await db.rpc('finish_paid_fulfillment_intent', {
    p_intent_id:intentId,p_token:token,p_outcome:outcome,
  });
  if (finished.error || finished.data !== true) throw new Error('paid_projection_finish_uncertain');
  return outcome;
}
