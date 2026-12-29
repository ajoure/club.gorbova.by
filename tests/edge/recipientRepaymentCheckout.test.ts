import { describe, expect, it, vi } from 'vitest';
import { load } from './zg27-ingress-harness';
import { ZG27_PRODUCT_ID } from '../../supabase/functions/_shared/zg27-policy';

function fixture(repayment = true, recipient: string | null = 'recipient') {
  const link: any = { id: 'synthetic-link', user_id: recipient, product_id: ZG27_PRODUCT_ID,
    status: 'active', amount: 30000, currency: 'BYN', payment_type: 'subscription',
    description: 'private recipient description', meta: repayment ? { repayment: { payment_type: 'subscription',
      schedule_minor: [30000, 30000], remaining_minor: 60000 } } : {} };
  const createUser = vi.fn(() => { throw Error('new user forbidden'); });
  const db = { from: vi.fn(() => {
    const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: link, error: null }) };
    return q;
  }), auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'other-payer' } }, error: null })), admin: { createUser } } };
  const requireRecipient = vi.fn(() => { throw Error('recipient login required'); });
  const checkout = vi.fn(async (input: any) => ({ success: true, owner: input.link.user_id }));
  const genericCheckout = vi.fn(() => { throw Error('new-sale checkout forbidden'); });
  const h = load('supabase/functions/public-checkout/index.ts', {
    'npm:@supabase/supabase-js@2': { createClient: () => db },
    '../_shared/zg27-policy.ts': { ZG27_PRODUCT_ID },
    '../_shared/cors.ts': { jsonResponse: (x: any) => Response.json(x), errorResponse: (error: string, status = 400) => Response.json({ error }, { status }) },
    '../_shared/zg27-checkout-guard.ts': { requireZg27Recipient: requireRecipient, Zg27CheckoutError: Error },
    '../_shared/installment-repayment-plan.ts': { RepaymentPlanError: class extends Error {} },
    '../_shared/existing-installment-checkout.ts': { createExistingInstallmentCheckout: checkout },
    '../_shared/access-alias-origin.ts': { resolvePublicReturnOrigin: () => 'https://synthetic.invalid' },
    '../_shared/create-payment-checkout.ts': { createPaymentCheckout: genericCheckout },
  });
  return { link, db, createUser, requireRecipient, checkout, genericCheckout, ...h };
}

describe('recipient-bound repayment public entry', () => {
  it.each([undefined, 'Bearer synthetic-session'])('GET permits anonymous/other payer without revealing recipient (%s)', async (auth) => {
    const f = fixture();
    const response = await f.handler(new Request('https://synthetic.invalid?token=synthetic', { headers: auth ? { Authorization: auth } : {} }));
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data).toMatchObject({ requires_auth: false, requires_identity_input: false, has_target_user: true, link_user_id: null });
    expect(JSON.stringify(data)).not.toContain('private recipient description');
    expect(JSON.stringify(data)).not.toContain('"recipient"');
    expect(f.requireRecipient).not.toHaveBeenCalled();
    expect(f.createUser).not.toHaveBeenCalled();
  });
  it('only authenticated owner receives saved-card ownership hint', async () => {
    const f = fixture();
    f.db.auth.getUser.mockResolvedValueOnce({ data: { user: { id: 'recipient' } }, error: null });
    const response = await f.handler(new Request('https://synthetic.invalid?token=synthetic', { headers: { Authorization: 'Bearer synthetic-session' } }));
    expect((await response.json()).link_user_id).toBe('recipient');
  });
  it.each([false, true])('new sales and unassigned repayment still require identity (%s)', async (isRepayment) => {
    const f = fixture(isRepayment, isRepayment ? null : 'recipient');
    const response = await f.handler(new Request('https://synthetic.invalid?token=synthetic'));
    expect((await response.json()).requires_auth).toBe(true);
  });
  it('anonymous POST ignores payer identity and uses only the existing recipient writer', async () => {
    const f = fixture();
    const response = await f.handler(new Request('https://synthetic.invalid', { method: 'POST',
      body: JSON.stringify({ url_token: 'synthetic', email: 'other@example.invalid', phone: '+000', user_id: 'other-payer' }) }));
    expect(await response.json()).toMatchObject({ success: true, owner: 'recipient' });
    expect(f.checkout).toHaveBeenCalledOnce();
    expect(Object.keys(f.checkout.mock.calls[0][0]).sort()).toEqual(['link', 'origin', 'supabase']);
    expect(f.createUser).not.toHaveBeenCalled();
    expect(f.genericCheckout).not.toHaveBeenCalled();
    expect(f.requireRecipient).not.toHaveBeenCalled();
  });
  it('new ZG27 sale POST retains recipient guard', async () => {
    const f = fixture(false);
    await f.handler(new Request('https://synthetic.invalid', { method: 'POST', body: JSON.stringify({ url_token: 'synthetic' }) }));
    expect(f.requireRecipient).toHaveBeenCalledOnce();
    expect(f.checkout).not.toHaveBeenCalled();
  });
});
