/** Translate Claude events without buffering the complete answer or tool input. */
type Event = { type: string; [key: string]: any };
const finish: Record<string, string> = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', tool_use: 'tool_calls', refusal: 'content_filter' };
export function toChatStream(events: AsyncIterable<Event>, options: { cancel: () => void; includeUsage?: boolean }): Response {
  const iterator = events[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const tools = new Map<number, number>();
  let id = '', model = '', inputTokens = 0, outputTokens = 0, reason = 'stop', stopped = false, cancelled = false;
  const frame = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
  const chunk = (delta: unknown, finishReason: string | null = null) => ({ id, object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta, finish_reason: finishReason }] });
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!cancelled) {
          const next = await iterator.next();
          if (cancelled) return;
          if (next.done) {
            if (!stopped) throw new Error('anthropic_stream_incomplete');
            controller.close(); return;
          }
          const event = next.value;
          if (event.type === 'error') throw new Error('anthropic_stream_error');
          if (event.type === 'message_start') {
            id = event.message.id; model = event.message.model;
            inputTokens = event.message.usage?.input_tokens ?? 0;
            outputTokens = event.message.usage?.output_tokens ?? 0;
            controller.enqueue(frame(chunk({ role: 'assistant', content: '' }))); return;
          }
          if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
            const index = tools.size; tools.set(event.index, index);
            controller.enqueue(frame(chunk({ tool_calls: [{ index, id: event.content_block.id, type: 'function',
              function: { name: event.content_block.name, arguments: '' } }] }))); return;
          }
          if (event.type === 'content_block_start' && event.content_block.type === 'text' && event.content_block.text) {
            controller.enqueue(frame(chunk({ content: event.content_block.text }))); return;
          }
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            controller.enqueue(frame(chunk({ content: event.delta.text }))); return;
          }
          if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') {
            const index = tools.get(event.index);
            if (index === undefined) throw new Error('anthropic_stream_tool_index');
            controller.enqueue(frame(chunk({ tool_calls: [{ index, function: { arguments: event.delta.partial_json } }] }))); return;
          }
          if (event.type === 'message_delta') {
            const stop = event.delta?.stop_reason;
            if (stop) reason = finish[stop] ?? 'stop';
            outputTokens = event.usage?.output_tokens ?? outputTokens;
          }
          if (event.type === 'message_stop') {
            stopped = true;
            controller.enqueue(frame(chunk({}, reason)));
            if (options.includeUsage) controller.enqueue(frame({ id, object: 'chat.completion.chunk', model, choices: [],
              usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens } }));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
            await iterator.return?.(); return;
          }
        }
      } catch {
        if (cancelled) return;
        options.cancel();
        controller.enqueue(frame({ error: { code: 'anthropic_stream_error', message: 'Поток AI прерван. Ответ может быть неполным.' } }));
        controller.close();
      }
    },
    cancel() { cancelled = true; options.cancel(); void iterator.return?.(); },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } });
}
