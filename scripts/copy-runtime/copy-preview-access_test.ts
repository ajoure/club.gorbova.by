const copyUrl = 'https://copy-test.supabase.co';
const source = await Deno.readTextFile(new URL('./copy-preview-access.ts', import.meta.url));
const { guardCopyHandler } = await import('data:application/typescript,' + encodeURIComponent(source.replace("'__GORBOVA_COPY_API_URL__'", JSON.stringify(copyUrl))));
const jwt = (role = 'service_role', ref = 'copy-test') => btoa('{}') + '.' + btoa(JSON.stringify({ role, ref })) + '.synthetic-signature';
Deno.test('copy requires native verification of a server JWT and fails closed', async () => {
  Deno.env.set('SUPABASE_URL', copyUrl);
  const originalFetch = globalThis.fetch;
  let nativeStatus = 401, nativeCalls = 0, called = 0, failNetwork = false;
  globalThis.fetch = async (input, init) => {
    nativeCalls++;
    if (String(input) !== copyUrl + '/rest/v1/profiles?select=id&limit=0' || init?.method !== 'HEAD'
      || init.redirect !== 'error' || init.cache !== 'no-store') throw new Error('unsafe_native_probe');
    const headers = new Headers(init.headers);
    if (headers.get('apikey') !== jwt() || headers.get('authorization') !== 'Bearer ' + jwt()) throw new Error('wrong_native_credential');
    if (failNetwork) throw new Error('synthetic_network_failure');
    return new Response(null, { status: nativeStatus });
  };
  try {
    const handler = guardCopyHandler(() => { called++; return new Response('called'); });
    for (const header of ['', 'Bearer wrong', 'Bearer {"role":"service_role"}', 'Bearer ' + jwt('authenticated'), 'Bearer ' + jwt('service_role', 'other-project')]) {
      if ((await handler(new Request(copyUrl, { headers: { authorization: header } }))).status !== 403) throw new Error('client_allowed');
    }
    if (nativeCalls || called) throw new Error('noncandidate_reached_native_or_handler');
    if ((await handler(new Request(copyUrl, { method: 'OPTIONS' }))).status !== 204 || nativeCalls || called) throw new Error('options_called_original');
    const request = () => new Request(copyUrl, { headers: { authorization: 'Bearer ' + jwt() } });
    if ((await handler(request())).status !== 403 || called || nativeCalls !== 1) throw new Error('fabricated_role_without_valid_signature_allowed');
    nativeStatus = 204;
    if ((await handler(request())).status !== 200 || called !== 1) throw new Error('native_verified_server_rejected');
    failNetwork = true;
    if ((await handler(request())).status !== 403 || called !== 1) throw new Error('native_failure_opened_handler');
    Deno.env.delete('SUPABASE_URL');
    try { await handler(request()); throw new Error('mismatch_allowed'); }
    catch (e) { if (!(e instanceof Error) || e.message !== 'copy_preview_target_mismatch') throw e; }
  } finally { globalThis.fetch = originalFetch; Deno.env.delete('SUPABASE_URL'); }
});
