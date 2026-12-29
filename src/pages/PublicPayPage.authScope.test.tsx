import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import PublicPayPage from './PublicPayPage';
import { ZG27_PRODUCT_ID } from '../../supabase/functions/_shared/zg27-policy';

const mock = vi.hoisted(() => ({ user: { id: 'actor-a' } as any, getSession: vi.fn(), rpc: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: mock.user }) }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { auth: { getSession: mock.getSession }, rpc: mock.rpc } }));
vi.mock('@/config/paymentFeatures', () => ({ SAVED_CARD_PAYMENTS_ENABLED: false }));
vi.mock('@/components/landing/LandingHeader', () => ({ LandingHeader: () => null }));
vi.mock('@/components/landing/LandingFooter', () => ({ LandingFooter: () => null }));
vi.mock('@/components/auth/InlineAuthForm', () => ({ InlineAuthForm: () => <div data-testid="identity-form" /> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('does not cache a switched account session under the earlier public-link actor key', async () => {
  let resolveOld: (value: any) => void = () => {};
  mock.user = { id: 'actor-a' };
  mock.rpc.mockResolvedValue({ data: { available_minor: 0, eligible: false }, error: null });
  mock.getSession.mockReset().mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValue({ data: { session: { user: { id: 'actor-b' }, access_token: 'synthetic-b' } } });
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ product_id: 'synthetic-product', product_name: 'Test',
    payment_type: 'one_time', amount: 100, currency: 'BYN', has_target_user: true, link_user_id: 'actor-b',
    requires_identity_input: false, requires_auth: false }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => <QueryClientProvider client={client}><MemoryRouter initialEntries={['/pay/test-token']}
    future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes><Route path="/pay/:token" element={<PublicPayPage />} /></Routes></MemoryRouter></QueryClientProvider>;
  const view = render(tree()); await waitFor(() => expect(mock.getSession).toHaveBeenCalledOnce());
  await act(async () => { mock.user = { id: 'actor-b' }; view.rerender(tree()); });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  await act(async () => { resolveOld({ data: { session: { user: { id: 'actor-b' }, access_token: 'synthetic-b' } } }); });
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer synthetic-b');
  expect(client.getQueryData(['public-pay','test-token','actor-a'])).toBeUndefined();
  expect(client.getQueryData(['public-pay','test-token','actor-b'])).toMatchObject({ link_user_id: 'actor-b' });
});

it.each([
  { repayment: true, recipient: true, asksIdentity: false },
  { repayment: false, recipient: true, asksIdentity: true },
  { repayment: true, recipient: false, asksIdentity: true },
])('anonymous ZG27 page asks for identity only outside recipient repayment: %j', async ({ repayment, recipient, asksIdentity }) => {
  mock.user = null;
  mock.getSession.mockReset().mockResolvedValue({ data: { session: null } });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ product_id: ZG27_PRODUCT_ID, product_name: 'Synthetic repayment',
    payment_type: 'subscription', amount: 30000, currency: 'BYN', has_target_user: recipient, link_user_id: null,
    repayment: repayment ? { existing_installment: true } : null,
    requires_identity_input: !recipient, requires_auth: asksIdentity })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/pay/synthetic-token']}
    future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes><Route path="/pay/:token" element={<PublicPayPage />} /></Routes></MemoryRouter></QueryClientProvider>);
  await view.findByRole('heading', { name: 'Synthetic repayment' });
  expect(Boolean(view.queryByTestId('identity-form'))).toBe(asksIdentity);
  expect(Boolean(view.queryByRole('button', { name: /Оплатить/ }))).toBe(!asksIdentity);
});
