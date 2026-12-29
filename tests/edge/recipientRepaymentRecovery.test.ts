import { expect, it, vi } from 'vitest';
import { load } from './zg27-ingress-harness';
import { RepaymentPlanError } from '../../supabase/functions/_shared/installment-repayment-plan';

function fixture(remoteState = 'canceled', uncertain = false) {
  const owned = { order_id: 'synthetic-order', link_id: 'synthetic-link', provider_subscription_id: 'sbs_synthetic',
    checkout_attempt_id: 'synthetic-attempt', provider_dispatched_at: '2026-01-01', schedule_minor: [30000, 30000], interval_days: 30 };
  const link = { id: owned.link_id, meta: { repayment: { original_order_id: owned.order_id } } };
  const rpc = vi.fn(async () => ({ data: { success: true, recovery: remoteState === 'redirecting' ? 'provider_pending_reused' : 'checkout_reset' }, error: null }));
  const db = { rpc, from(table: string) {
    const q: any = { select: () => q, eq: () => q, order: () => q, limit: () => q,
      maybeSingle: async () => ({ data: table === 'payment_links' ? link : owned, error: null }) };
    return q;
  } };
  const fetch = vi.fn(async () => {
    if (uncertain) throw Error('timeout');
    return Response.json({ subscription: { id: owned.provider_subscription_id, state: remoteState,
      tracking_id: `repayment:${link.id}:order:${owned.order_id}:attempt:${owned.checkout_attempt_id}`,
      paid_billing_cycles: 0, checkout_url: 'https://checkout.bepaid.by/synthetic',
      plan: { amount: 30000, currency: 'BYN', infinite: false, billing_cycles: 2, interval: 30, interval_unit: 'day' } } });
  });
  const h = load('supabase/functions/_shared/installment-checkout-recovery.ts', {
    './bepaid-credentials.ts': { getBepaidCredsStrict: async () => ({}), isBepaidCredsError: () => false, createBepaidAuthHeader: () => 'synthetic' },
    './installment-repayment-plan.ts': { RepaymentPlanError },
  }, { fetch, AbortSignal });
  return { rpc, fetch, call: () => h.exports.recoverInstallmentCheckout(db, 'synthetic-admin', owned.order_id) };
}

it('existing recovery uses exact bank terminal proof and the canonical reset RPC, with no bank POST', async () => {
  const f = fixture();
  expect(await f.call()).toMatchObject({ recovery: 'checkout_reset' });
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(f.fetch.mock.calls[0][1].method).toBeUndefined();
  expect(f.rpc).toHaveBeenCalledWith('recover_installment_replacement_v1', expect.objectContaining({
    p_mode: 'bank_terminal', p_link: 'synthetic-link', p_proof: expect.objectContaining({ state: 'canceled', zero_paid: true }),
  }));
});

it('a still-live bank mandate takes the existing reuse path instead of reset/new form', async () => {
  const f = fixture('redirecting');
  expect(await f.call()).toMatchObject({ recovery: 'provider_pending_reused' });
  expect(f.rpc.mock.calls[0][1].p_mode).toBe('bank_pending');
});

it('unknown bank result cannot call reset or create another provider subscription', async () => {
  const f = fixture('canceled', true);
  await expect(f.call()).rejects.toThrow();
  expect(f.rpc).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledOnce();
});
