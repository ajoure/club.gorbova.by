import { withFixtureAdminMfaGate } from './admin-mfa-fixture';
// Execute the actual Deno handler with synthetic dependencies; no network, writes, or payments.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkoutDiagnosticContext, logCheckoutFailure, safeCheckoutError } from '../../supabase/functions/bepaid-create-token/diagnostics';
import { ComposableCheckoutError } from '../../supabase/functions/_shared/resolve-composable-checkout';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const secret = 'SyntheticAlphabeticCredentialNotReal';
const privateText = `${secret} customer@example.invalid +375291234567 4111111111111111 Bearer eyJhbGciOi.test.signature https://example.invalid/pay?token=${secret}`;
const source = readFileSync('supabase/functions/bepaid-create-token/index.ts', 'utf8').replace(/^import .*;\n/gm, '');
const executable = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
afterEach(() => vi.restoreAllMocks());

function fixture(options: { quoteError?: unknown; checkoutError?: unknown; checkoutFailure?: string; orderError?: unknown; materializeError?: unknown; setupError?: unknown; profileError?: unknown } = {}) {
  let handler!: (req: Request) => Promise<Response>;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const inserts: Array<{ table: string; value: any }> = [];
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: uuid(4), email: 'synthetic@example.invalid' } } }) },
    from(table: string) {
      let op = 'read';
      const chain: any = {
        select: () => chain, eq: () => chain, order: () => chain, limit: () => chain,
        maybeSingle: () => chain, single: () => chain,
        update: () => { if ('profileError' in options) throw options.profileError; return chain; },
        insert: (value: any) => { op = 'insert'; inserts.push({ table, value }); return chain; },
        then(resolve: (result: any) => unknown) {
          const data = table === 'products_v2' ? { id: uuid(1), name: 'Synthetic product', currency: 'BYN' }
            : table === 'tariff_offers' ? { id: uuid(2), tariff_id: uuid(3), amount: 125, is_active: true, offer_type: 'pay_now', meta: { acquiring: { allowed_payment_providers: ['stripe'], stripe: { account_code: 'test' } } } }
            : table === 'tariffs' ? { id: uuid(3), original_price: 125 }
            : table === 'payment_settings' ? [] : null;
          return Promise.resolve({ data, error: table === 'orders' && op === 'insert' ? options.orderError : null }).then(resolve);
        },
      };
      return chain;
    },
  };
  const quote = { total: 125, items: [{ product_name: 'Synthetic product' }] };
  const resolver = vi.fn(async () => { if ('quoteError' in options) throw options.quoteError; return quote; });
  const checkout = vi.fn(async (_params: any) => {
    if ('checkoutError' in options) throw options.checkoutError;
    if (options.checkoutFailure) return { success: false, error: options.checkoutFailure };
    return { success: true, order_id: uuid(5), redirect_url: 'https://example.invalid/checkout', provider: 'stripe' };
  });
  const materialize = vi.fn(async () => { if ('materializeError' in options) throw options.materializeError; });
  const injected = {
    createClient: () => { if ('setupError' in options) throw options.setupError; return db; },
    assertZg27Checkout: async () => ({ applicable: false }),
    ComposableCheckoutError, resolveComposableCheckout: resolver, createPaymentCheckout: checkout,
    materializeComposableOrderGroup: materialize,
    checkoutDiagnosticContext, logCheckoutFailure,
    composableDiagnosticCodes: new Set(['addon_not_allowed', 'parent_offer_lookup_failed']),
    resolvePublicReturnOrigin: () => 'https://example.invalid',
    getBepaidCredsStrict: async () => ({ shop_id: 1, creds_source: 'synthetic' }),
    isBepaidCredsError: () => false,
    resolveReferralCheckoutDiscount: async ({ amountMinor }: any) => ({ finalAmountMinor: amountMinor }),
    referralDiscountMeta: () => ({}),
    Deno: { env: { get: () => 'synthetic' }, serve: (fn: typeof handler) => { handler = fn; } },
  };
  new Function(...Object.keys(injected), 'withAdminMfaGate', executable)(...Object.values(injected), withFixtureAdminMfaGate);
  const request = (overrides: object = {}) => handler(new Request('https://example.invalid', {
    method: 'POST', headers: { Authorization: 'Bearer synthetic' },
    body: JSON.stringify({ productId: uuid(1), offerId: uuid(2), tariffCode: 'full', customerEmail: 'synthetic@example.invalid', isOneTime: true, isTrial: false, ...overrides }),
  }));
  return { request, handler, resolver, checkout, materialize, errors, inserts };
}

function diagnostic(errors: ReturnType<typeof vi.spyOn>) {
  const calls = errors.mock.calls.filter(call => call[0] === '[bepaid-create-token] checkout_failure');
  expect(calls).toHaveLength(1);
  return calls[0][1] as any;
}

describe('checkout strict diagnostic privacy', () => {
  it.each([
    new Error(privateText), { name: secret, code: secret, message: privateText, details: { card: privateText } },
    { name: 'PostgrestError', code: '23505', message: privateText, details: JSON.stringify({ token: secret, email: 'customer@example.invalid' }) },
    { message: 'checkout_metadata_persist_failed ' + secret, stack: privateText, cause: { password: secret } },
    privateText, null, 123, Symbol(secret),
  ])('never serializes unapproved error text or structures', error => {
    const result = JSON.stringify(safeCheckoutError(error));
    for (const value of [secret, 'example.invalid', '+375', '411111', 'eyJhbGci', 'https://', 'Bearer']) expect(result).not.toContain(value);
    expect(JSON.parse(result).details).toBe('[redacted]');
  });
  it('does not execute getters/toJSON/toString or traverse cyclic error details', () => {
    const invoked = vi.fn(() => { throw Error('getter executed'); });
    const cyclic: any = { details: {} }; cyclic.details.self = cyclic;
    for (const key of ['name', 'code', 'message']) Object.defineProperty(cyclic, key, { get: invoked });
    cyclic.toJSON = invoked; cyclic.toString = invoked;
    expect(safeCheckoutError(cyclic)).toEqual({ name: 'Error', code: null, message: '[redacted]', details: '[redacted]' });
    expect(invoked).not.toHaveBeenCalled();
    expect(() => safeCheckoutError(new Proxy({}, { getOwnPropertyDescriptor: invoked }))).not.toThrow();
  });
  it('preserves built-in error names through descriptors and refuses shadowing getters or unknown names', () => {
    expect(safeCheckoutError(new TypeError(privateText)).name).toBe('TypeError');
    expect(safeCheckoutError(new SyntaxError(privateText)).name).toBe('SyntaxError');
    const shadowed = new TypeError(privateText); const getter = vi.fn(() => secret);
    Object.defineProperty(shadowed, 'name', { get: getter });
    expect(safeCheckoutError(shadowed).name).toBe('Error'); expect(getter).not.toHaveBeenCalled();
    expect(safeCheckoutError({ name: secret }).name).toBe('Error');
  });
  it('accepts only technical UUIDs, fixed known tariff codes and real booleans', () => {
    expect(checkoutDiagnosticContext({ productId: uuid(1), offerId: uuid(2), tariffCode: 'full', isOneTime: true, isTrial: false })).toEqual({ productId: uuid(1), offerId: uuid(2), tariffCode: 'full', isOneTime: true, isTrial: false });
    expect(checkoutDiagnosticContext({ productId: privateText, offerId: { toString: () => secret }, tariffCode: secret, isOneTime: secret, isTrial: 1 })).toEqual({ productId: null, offerId: null, tariffCode: null, isOneTime: null, isTrial: null });
  });
  it('keeps only exact allowlisted SQLSTATE/signature and no raw details', () => {
    expect(safeCheckoutError({ name: 'PostgrestError', code: '23505', message: privateText, details: privateText })).toEqual({ name: 'PostgrestError', code: '23505', message: '[redacted]', details: '[redacted]' });
    expect(safeCheckoutError(new Error('checkout_metadata_persist_failed')).message).toBe('checkout_metadata_persist_failed');
  });
});

describe('bepaid-create-token failure boundaries', () => {
  it('retains OPTIONS without starting the client or diagnostics', async () => {
    const h = fixture({ setupError: new Error(privateText) });
    const response = await h.handler(new Request('https://example.invalid', { method: 'OPTIONS' }));
    expect(response.status).toBe(200); expect(h.errors).not.toHaveBeenCalled(); expect(h.checkout).not.toHaveBeenCalled();
  });
  it('outer catch retains HTTP200, legacy error/fallback/details, with safe additive code', async () => {
    const h = fixture({ setupError: new Error(privateText) });
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: false, error: 'Payment service error', fallback: true, details: { provider: 'bepaid', flow: 'unexpected_error' }, error_code: 'payment_service_error' });
    expect(diagnostic(h.errors)).toMatchObject({ stage: 'request_setup', productId: null, error_code: 'payment_service_error', error: { message: '[redacted]' } });
    expect(h.checkout).not.toHaveBeenCalled();
  });
  it('keeps the legacy handler response when the diagnostic sink throws', async () => {
    const h = fixture({ setupError: new TypeError(privateText) });
    h.errors.mockImplementation(() => { throw Error('sink failed'); });
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ error: 'Payment service error', fallback: true, error_code: 'payment_service_error' });
  });
  it.each([['addon_not_allowed', 400], ['parent_offer_lookup_failed', 500]] as const)('classifies typed composable %s before the provider, preserving HTTP200', async (code, status) => {
    const h = fixture({ quoteError: new ComposableCheckoutError(code, status) });
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: false, error: 'Payment service error', fallback: true, error_code: code, details: { error_status: status } });
    expect(diagnostic(h.errors)).toMatchObject({ stage: 'composable_quote', productId: uuid(1), offerId: uuid(2), tariffCode: 'full', isOneTime: true, isTrial: false });
    expect(h.checkout).not.toHaveBeenCalled(); expect(h.materialize).not.toHaveBeenCalled();
  });
  it('unknown typed code or external exception is redacted, never reflected or retried', async () => {
    const h = fixture({ quoteError: new ComposableCheckoutError(privateText, 418) });
    const response = await h.request({ tariffCode: secret });
    const payload = await response.json();
    expect(payload.error_code).toBe('composable_checkout_failed'); expect(payload.details.error_status).toBeUndefined();
    expect(diagnostic(h.errors).tariffCode).toBeNull();
    expect(JSON.stringify(h.errors.mock.calls)).not.toContain(secret);
    expect(h.checkout).not.toHaveBeenCalled();
  });
  it('does not retry, switch provider, or claim payment not started after helper persistence throw', async () => {
    const h = fixture({ checkoutError: new Error('checkout_metadata_persist_failed') });
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ error: 'Payment service error', fallback: true, error_code: 'payment_checkout_failed' });
    expect(h.checkout).toHaveBeenCalledTimes(1); expect(h.checkout.mock.calls[0][0]).toMatchObject({ provider: 'stripe', amount: 12500, payment_type: 'one_time' });
    expect(diagnostic(h.errors)).toMatchObject({ stage: 'create_checkout', error: { message: 'checkout_metadata_persist_failed' } });
    expect(h.materialize).not.toHaveBeenCalled();
  });
  it('keeps existing success:false legacy provider error in response but does not log its raw text', async () => {
    const h = fixture({ checkoutFailure: privateText });
    const response = await h.request();
    expect(await response.json()).toMatchObject({ error: privateText, fallback: true, error_code: 'payment_checkout_rejected', details: { flow: 'one_time_checkout_early', provider: 'stripe' } });
    expect(diagnostic(h.errors).error.message).toBe('[redacted]');
    expect(JSON.stringify(h.errors.mock.calls)).not.toContain(secret); expect(h.checkout).toHaveBeenCalledTimes(1);
  });
  it('retains failed legacy order HTTP500/text, never logs row data or SQL detail', async () => {
    const h = fixture({ orderError: { name: 'PostgrestError', code: '23505', message: privateText, details: privateText } });
    const response = await h.request({ isOneTime: false });
    expect(response.status).toBe(500); expect(await response.json()).toEqual({ success: false, error: 'Failed to create order', error_code: 'order_creation_failed' });
    expect(diagnostic(h.errors)).toMatchObject({ stage: 'create_order', error: { code: '23505', message: '[redacted]' } });
    expect(h.inserts).toHaveLength(1); expect(h.checkout).not.toHaveBeenCalled();
  });
  it('identifies a profile update exception before checkout without logging customer input', async () => {
    const h = fixture({ profileError: new Error(privateText) });
    const response = await h.request({ customerFirstName: 'SyntheticName', customerPhone: '+375291234567' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ error_code: 'payment_service_error' });
    expect(diagnostic(h.errors)).toMatchObject({ stage: 'profile_update', error: { message: '[redacted]' } });
    expect(JSON.stringify(h.errors.mock.calls)).not.toContain('SyntheticName'); expect(h.checkout).not.toHaveBeenCalled();
  });
  it('unexpected checkout rejection text cannot escape into structured diagnostics', async () => {
    const h = fixture({ checkoutError: { name: secret, code: secret, message: privateText, details: { password: secret } } });
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ error: 'Payment service error', error_code: 'payment_checkout_failed' });
    expect(JSON.stringify(diagnostic(h.errors))).not.toContain(secret); expect(h.checkout).toHaveBeenCalledTimes(1);
  });
  it('keeps the existing materialization error contract, with safe diagnostics and no repeat checkout', async () => {
    const h = fixture({ materializeError: new Error(privateText) });
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ error: 'Не удалось сохранить состав покупки. Платёж не начат.', fallback: true, error_code: 'composable_materialization_failed', details: { orderId: uuid(5) } });
    expect(diagnostic(h.errors)).toMatchObject({ stage: 'materialize_order', error: { message: '[redacted]' } });
    expect(h.checkout).toHaveBeenCalledTimes(1); expect(h.materialize).toHaveBeenCalledTimes(1);
  });
  it('preserves one-time success/provider/price and does not add failure fields', async () => {
    const h = fixture(); const response = await h.request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, redirectUrl: 'https://example.invalid/checkout', orderId: uuid(5), provider: 'stripe' });
    expect(h.checkout).toHaveBeenCalledTimes(1); expect(h.materialize).toHaveBeenCalledTimes(1); expect(h.errors).not.toHaveBeenCalled();
  });
});
