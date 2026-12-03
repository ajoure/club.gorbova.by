/** Public confirmation. The opaque token arrives in a fragment, never a page request/referrer. */
export async function mountEmailUnsubscribe(doc: Document, browser: Window, request: typeof fetch, config: { apiBase: string; publishableKey: string }) {
  const token = new URLSearchParams(browser.location.hash.slice(1)).get('token');
  // Remove it before any UI work; retain only in this closure for confirmation.
  browser.history.replaceState(null, '', browser.location.pathname);
  const status = doc.getElementById('status')!;
  const button = doc.getElementById('confirm') as HTMLButtonElement;
  const invalid = 'Ссылка недействительна. Используйте ссылку отписки из полученного письма.';
  const unavailable = 'Не удалось обработать запрос. Попробуйте ещё раз позже.';
  const done = 'Вы исключены из массовых email-рассылок Gorbova.by. Служебные письма по вашим покупкам и входу в кабинет сохраняются.';
  if (!token || !/^smtp1_[A-Za-z0-9_-]{16,684}$/.test(token)) { status.textContent = invalid; return; }
  const endpoint = new URL('/functions/v1/handle-email-unsubscribe', config.apiBase);
  const headers = { apikey: config.publishableKey, 'Content-Type': 'application/json' };
  const call = () => request(endpoint, { method: 'POST', headers, body: JSON.stringify({ token }), credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  // GET alone verifies without changing recipient preferences.
  const verifyUrl = new URL(endpoint); verifyUrl.searchParams.set('token', token);
  try {
    const response = await request(verifyUrl, { headers: { apikey: config.publishableKey }, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
    const data = await response.json();
    if (!response.ok) { status.textContent = response.status >= 500 ? unavailable : invalid; return; }
    if (data.reason === 'already_unsubscribed') { status.textContent = done; return; }
    if (data.valid !== true) { status.textContent = invalid; return; }
    status.textContent = 'Подтвердите, что больше не хотите получать массовые письма Gorbova.by.';
    button.hidden = false;
    button.onclick = async () => {
      button.disabled = true;
      try {
        const result = await call();
        const data = await result.json();
        if (!result.ok || data.success !== true) throw new Error('unsubscribe_unavailable');
        status.textContent = done; button.hidden = true;
      } catch { status.textContent = unavailable; }
      finally { button.disabled = false; }
    };
  } catch { status.textContent = unavailable; }
}
