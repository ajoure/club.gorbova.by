import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mountEmailUnsubscribe } from './emailUnsubscribePage';

const token = 'smtp1_' + 'a'.repeat(64);
const config = { apiBase: 'https://api.example.invalid', publishableKey: 'synthetic-public-key' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
beforeEach(() => {
  document.body.innerHTML = '<p id="status"></p><button id="confirm" hidden>Подтвердить отписку</button>';
  window.history.replaceState(null, '', '/email-unsubscribe.html#token=' + token);
});
describe('standalone recipient confirmation', () => {
  it('removes fragment, verifies without auth/cookies and does not unsubscribe on load', async () => {
    const request = vi.fn<typeof fetch>(async () => json({ valid: true }));
    await mountEmailUnsubscribe(document, window, request, config);
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('');
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(request.mock.calls[0][1]).not.toHaveProperty('method', 'POST');
    expect(document.body.textContent).not.toContain(token);
    expect((document.getElementById('confirm') as HTMLButtonElement).hidden).toBe(false);
  });
  it('confirms only on click; double click cannot dispatch twice; generic success', async () => {
    let complete!: (value: Response) => void;
    const request = vi.fn().mockResolvedValueOnce(json({ valid: true })).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await mountEmailUnsubscribe(document, window, request, config);
    const button = document.getElementById('confirm') as HTMLButtonElement;
    button.click(); button.click();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]).toMatchObject({ method: 'POST', credentials: 'omit', body: JSON.stringify({ token }) });
    complete(json({ success: true }));
    await vi.waitFor(() => expect(button.hidden).toBe(true));
    expect(document.body.textContent).toContain('исключены из массовых');
  });
  it('does not request anything for an absent or invalid fragment', async () => {
    window.history.replaceState(null, '', '/email-unsubscribe.html#token=invalid');
    const request = vi.fn();
    await mountEmailUnsubscribe(document, window, request, config);
    expect(request).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Ссылка недействительна');
  });
  it('does not expose server or network error details', async () => {
    const request = vi.fn(async () => { throw Error('SYNTHETIC_PRIVATE_DETAIL'); });
    await mountEmailUnsubscribe(document, window, request, config);
    expect(document.body.textContent).toContain('Попробуйте ещё раз позже');
    expect(document.body.textContent).not.toContain('SYNTHETIC_PRIVATE_DETAIL');
  });
  it('does not ask for confirmation again when already suppressed', async () => {
    const request = vi.fn(async () => json({ valid: false, reason: 'already_unsubscribed' }));
    await mountEmailUnsubscribe(document, window, request, config);
    expect((document.getElementById('confirm') as HTMLButtonElement).hidden).toBe(true);
    expect(document.body.textContent).toContain('исключены из массовых');
  });
});
