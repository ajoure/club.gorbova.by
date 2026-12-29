import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

/** A stale redirecting row alone never proves that an SBS is unpaid. */
export async function inspectUnpaidProviderCancellation(db: SupabaseClient, id: string, meta: { tracking_id?: string; repayment?: { payment_link_id?: string } } | null, auth: string) {
  const tracking = meta?.tracking_id;
  const linkId = meta?.repayment?.payment_link_id;
  if (linkId) {
    const payments = await db.from('payments_v2').select('id')
      .eq('meta->>payment_link_id', linkId).limit(1);
    if (payments.error || payments.data?.length) throw new Error('redirecting_requires_reconciliation');
  }
  if (tracking) {
    const queue = await db.from('payment_reconcile_queue').select('id')
      .eq('tracking_id', tracking).limit(1);
    // Any unresolved receipt needs accounting review before a mandate is reset.
    if (queue.error || queue.data?.length) throw new Error('redirecting_requires_reconciliation');
  }
  return await readUnpaidProviderState(id, auth);
}

export async function readUnpaidProviderState(id: string, auth: string) {
  const response = await fetch(`https://api.bepaid.by/subscriptions/${encodeURIComponent(id)}`, {
    headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('redirecting_bank_proof_required');
  const body = await response.json();
  const remote = body.subscription || body;
  const state = String(remote.state || remote.status || '').toLowerCase();
  if (remote.id !== id || !Number.isInteger(remote.paid_billing_cycles) || remote.paid_billing_cycles !== 0
      || ['successful', 'succeeded', 'settled', 'authorized'].includes(String(remote.last_transaction?.status || '').toLowerCase())
      || !['pending', 'redirecting', 'canceled', 'cancelled', 'terminated'].includes(state)) {
    throw new Error('redirecting_requires_reconciliation');
  }
  return state;
}
