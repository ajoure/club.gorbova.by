import { toChatStream } from './ai-gateway-stream.ts';
import { aiFetch } from './ai-gateway.ts';
import { COPY_API_URL, copyMailUnavailable } from './copy-provider-config.ts';
function assert(value: unknown, message = 'assertion') { if (!value) throw new Error(message); }
async function* events(items: any[]) { for (const item of items) yield item; }
const start = { type: 'message_start', message: { id: 'synthetic', model: 'claude', usage: { input_tokens: 11 } } };
const stop = { type: 'message_stop' };
async function output(items: any[], includeUsage = false) {
  const response = toChatStream(events(items), { cancel() {}, includeUsage });
  assert(response.headers.get('content-type')?.startsWith('text/event-stream'));
  return (await response.text()).split('\n\n').filter(Boolean).map(x => x.slice(6)).map(x => x === '[DONE]' ? x : JSON.parse(x));
}
Deno.test('stream forwards Unicode progressively and finishes only on message_stop', async () => {
  const parts = await output([start, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Привет 👋' } },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 7 } }, stop], true);
  assert(parts[1].choices[0].delta.content === 'Привет 👋');
  assert(parts[2].choices[0].finish_reason === 'length');
  assert(parts[3].usage.total_tokens === 18);
  assert(parts.at(-1) === '[DONE]');
});
Deno.test('tools use contiguous indexes independently from thinking block indexes', async () => {
  const parts = await output([start,
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'read', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 't2', name: 'other', input: {} } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, stop]);
  const calls = parts.flatMap(p => p.choices?.[0]?.delta?.tool_calls ?? []);
  assert(calls.map(c => c.index).join() === '0,0,0,1');
  assert(calls.slice(1,3).map(c => c.function.arguments).join('') === '{"a":1}');
  assert(parts.at(-2).choices[0].finish_reason === 'tool_calls');
});
Deno.test('truncated or failed streams emit sanitized error and never DONE', async () => {
  for (const last of [{ type: 'error', error: { message: 'SECRET' } }, { type: 'ping' }]) {
    const parts = await output([start, last]);
    assert(parts.at(-1).error.code === 'anthropic_stream_error');
    assert(!JSON.stringify(parts).includes('SECRET'));
    assert(!parts.includes('[DONE]'));
  }
});
Deno.test('client cancellation aborts upstream', async () => {
  let cancelled = 0;
  const response = toChatStream(events([start, stop]), { cancel() { cancelled++; } });
  const reader = response.body!.getReader();
  await reader.read(); await reader.cancel();
  assert(cancelled === 1);
});
Deno.test('copy never falls back to Lovable for missing provider, audio or invalid bodies', async () => {
  const old = Deno.env.get('SUPABASE_URL'), key = Deno.env.get('ANTHROPIC_API_KEY'), original = globalThis.fetch;
  let network = 0;
  globalThis.fetch = (() => { network++; throw new Error('unexpected_network'); }) as typeof fetch;
  Deno.env.set('SUPABASE_URL', COPY_API_URL); Deno.env.delete('ANTHROPIC_API_KEY');
  try {
    assert((await aiFetch('https://ai.gateway.lovable.dev/v1/chat/completions', { body: '{}' })).status === 503);
    Deno.env.set('ANTHROPIC_API_KEY', 'synthetic-not-a-key');
    for (const body of [{ modalities: ['image'] }, { messages: [{ role: 'user', content: [{ type: 'input_audio' }] }] }]) {
      assert((await aiFetch('https://ai.gateway.lovable.dev/v1/chat/completions', { body: JSON.stringify(body) })).status === 503);
    }
    assert((await aiFetch('https://ai.gateway.lovable.dev/v1/audio/transcriptions', { body: new FormData() })).status === 503);
    assert((await aiFetch('https://ai.gateway.lovable.dev/v1/chat/completions', { body: '{' })).status === 400);
    assert(copyMailUnavailable()?.status === 503); assert(network === 0);
  } finally {
    globalThis.fetch = original;
    old === undefined ? Deno.env.delete('SUPABASE_URL') : Deno.env.set('SUPABASE_URL', old);
    key === undefined ? Deno.env.delete('ANTHROPIC_API_KEY') : Deno.env.set('ANTHROPIC_API_KEY', key);
  }
});
