export type JsonRecord = Record<string, unknown>;
export interface PaidPrimaryExpected {
  order: JsonRecord; receipt: JsonRecord; entitlement: JsonRecord | null;
  subscription: JsonRecord | null; cleanup_subscriptions: JsonRecord[];
  collision_entitlement?: JsonRecord | null;
}
export interface PaidPrimaryCommitInput {
  orderId: string; receiptId: string; productId: string;
  expected: PaidPrimaryExpected; plan: PaidPrimaryPlan;
}
export type PaidPrimaryManualReview = {
  kind:'manual_review';operation_id:string;entitlement_id:string|null;subscription_id:string|null;
  access_end_at:string|null;intents:unknown[];reason:'legacy_window_unproven'|'missing_projection'|'receipt_identity_mismatch';
};
export type PaidPrimaryCommitResult = PaidPrimaryManualReview | {
  kind: 'committed' | 'replay' | 'legacy_fulfilled';
  operation_id: string; entitlement_id: string; subscription_id: string | null;
  access_start_at: string; access_end_at: string;
  intents: unknown[];
};
export interface PaidPrimaryPlan {
  window: { start: string; end: string; rule: string };
  entitlement: { mode: 'insert' | 'update'; record: JsonRecord };
  subscription: { mode: 'none' | 'insert' | 'update'; record: JsonRecord };
  disable_auto_renew_ids: string[]; effects: JsonRecord[];
}
const entFields = new Set(['id','status','expires_at','product_code','meta']);
const subFields = new Set(['id','status','access_start_at','access_end_at','next_charge_at',
  'payment_method_id','auto_renew','tariff_id','billing_type','meta']);
function copyAllowed(record: JsonRecord, fields: Set<string>): JsonRecord {
  for (const key of Object.keys(record)) if (!fields.has(key)) throw new Error('paid_primary_plan_field_invalid');
  return structuredClone(record);
}
/** Explicit typed envelope; the RPC must independently verify paid evidence/CAS. */
export function buildPaidPrimaryPlan(input: PaidPrimaryPlan): PaidPrimaryPlan {
  const start = Date.parse(input.window.start), end = Date.parse(input.window.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || !input.window.rule)
    throw new Error('paid_primary_plan_window_invalid');
  if (!['insert','update'].includes(input.entitlement.mode) || !['none','insert','update'].includes(input.subscription.mode))
    throw new Error('paid_primary_plan_mode_invalid');
  if (input.subscription.mode === 'none' && Object.keys(input.subscription.record).length)
    throw new Error('paid_primary_plan_none_payload');
  if (new Set(input.disable_auto_renew_ids).size !== input.disable_auto_renew_ids.length)
    throw new Error('paid_primary_plan_duplicate_cleanup');
  return { window: {...input.window},
    entitlement: { mode: input.entitlement.mode, record: copyAllowed(input.entitlement.record,entFields) },
    subscription: { mode: input.subscription.mode, record: copyAllowed(input.subscription.record,subFields) },
    disable_auto_renew_ids: [...input.disable_auto_renew_ids], effects: structuredClone(input.effects) };
}
export function classifyPaidPrimaryReplay(input: {
  orderBasedOnly: boolean; entitlementMatches: boolean; entitlementActive: boolean;
  entitlementWindowReached: boolean; subscriptionMatches: boolean; subscriptionWindowReached: boolean;
}): 'missing' | 'stale' | 'fulfilled' {
  if (!input.entitlementMatches || (!input.orderBasedOnly && !input.subscriptionMatches)) return 'missing';
  if (!input.entitlementActive || !input.entitlementWindowReached || (!input.orderBasedOnly && !input.subscriptionWindowReached)) return 'stale';
  return 'fulfilled';
}

/** Fail closed: no direct-write fallback, no automatic retry after uncertain RPC. */
export async function commitPaidPrimaryPlan(
  db: { rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> },
  input: PaidPrimaryCommitInput,
): Promise<PaidPrimaryCommitResult> {
  const plan = buildPaidPrimaryPlan(input.plan);
  const { data, error } = await db.rpc('commit_paid_primary_fulfillment', {
    p_order_id: input.orderId, p_receipt_id: input.receiptId, p_product_id: input.productId,
    p_expected: input.expected, p_plan: plan,
  });
  if (error) throw new Error('paid_primary_commit_failed');
  const result = data as Partial<PaidPrimaryCommitResult> | null;
  if(result?.kind==='manual_review'){
    if(!result.operation_id||!['legacy_window_unproven','missing_projection','receipt_identity_mismatch'].includes(String(result.reason))||!Array.isArray(result.intents)||result.intents.length)
      throw new Error('paid_primary_commit_result_uncertain');
    return result as PaidPrimaryManualReview;
  }
  if (!result || !['committed','replay','legacy_fulfilled'].includes(result.kind || '') ||
      !result.operation_id || !result.entitlement_id || !result.access_end_at || !Array.isArray(result.intents)) {
    // The operation may have committed; the caller must inspect the same key.
    throw new Error('paid_primary_commit_result_uncertain');
  }
  return result as PaidPrimaryCommitResult;
}
