import { guardCopyHandler, COPY_URL } from './copy-preview-access.ts';
Deno.test('copy rejects anonymous, fabricated role and wrong credentials before handler', async () => {
  Deno.env.set('SUPABASE_URL',COPY_URL);
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY','synthetic-server-only');
  let called = 0;
  const handler = guardCopyHandler(() => { called++;return new Response('called'); });
  for (const header of ['', 'Bearer synthetic-wrong', 'Bearer {"role":"service_role"}']) {
    const r = await handler(new Request('https://copy.invalid', { headers: { authorization: header } }));
    if (r.status !== 403) throw new Error('client_not_blocked');
  }
  const options = await handler(new Request('https://copy.invalid', { method: 'OPTIONS' }));
  if (options.status !== 204 || called) throw new Error('options_called_original_handler');
  const allowed = await handler(new Request('https://copy.invalid', { headers: { authorization:'Bearer synthetic-server-only' } }));
  if (allowed.status !== 200 || called !== 1) throw new Error('service_handler_failed');
  Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
  if ((await handler(new Request('https://copy.invalid'))).status !== 403) throw new Error('missing_secret_allowed');
  Deno.env.delete('SUPABASE_URL');
  try { handler(new Request('https://copy.invalid'));throw new Error('mismatch_allowed'); }
  catch (e) { if (!(e instanceof Error) || e.message !== 'copy_preview_target_mismatch') throw e; }
});
