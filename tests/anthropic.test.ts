import { describe, expect, it } from 'vitest';
import {
  anthropicResponseToOpenAI,
  anthropicStreamToOpenAI,
  createAnthropicStreamState,
  mapStopReason,
  openAIToAnthropic,
} from '../server/gateway/anthropic.js';
import { parseSSE, sseData } from '../server/gateway/sse.js';

function streamFrom(parts: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part);
      controller.close();
    },
  });
}

describe('openAIToAnthropic', () => {
  it('converts system, messages, tools and tool results', () => {
    const result = openAIToAnthropic(
      {
        model: 'public-model',
        max_tokens: 256,
        temperature: 0.2,
        stop: ['END'],
        messages: [
          { role: 'system', content: 'You are terse.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is in this image?' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ],
          },
          {
            role: 'assistant',
            content: 'Let me check.',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{"q":"cat"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '{"answer":42}' },
          { role: 'user', content: 'Thanks, summarize.' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'lookup',
              description: 'Look something up',
              parameters: { type: 'object', properties: { q: { type: 'string' } } },
            },
          },
        ],
        tool_choice: 'auto',
      },
      'claude-upstream',
      false,
    );

    expect(result.model).toBe('claude-upstream');
    expect(result.max_tokens).toBe(256);
    expect(result.system).toBe('You are terse.');
    expect(result.temperature).toBe(0.2);
    expect(result.stop_sequences).toEqual(['END']);
    expect(result.stream).toBeUndefined();
    expect(result.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this image?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'cat' } },
        ],
      },
      {
        // consecutive user messages (tool result + user text) are merged into one
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: '{"answer":42}' },
          { type: 'text', text: 'Thanks, summarize.' },
        ],
      },
    ]);
    expect(result.messages).toHaveLength(3);
    expect(result.tools).toEqual([
      {
        name: 'lookup',
        description: 'Look something up',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ]);
    expect(result.tool_choice).toEqual({ type: 'auto' });
  });

  it('defaults max_tokens, maps tool_choice and handles JSON response_format', () => {
    const result = openAIToAnthropic(
      {
        model: 'm',
        messages: [{ role: 'user', content: 'Return JSON' }],
        response_format: { type: 'json_object' },
        tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }],
        tool_choice: { type: 'function', function: { name: 'noop' } },
      },
      'up',
      true,
    );
    expect(result.max_tokens).toBe(4096);
    expect(result.stream).toBe(true);
    expect(result.tool_choice).toEqual({ type: 'tool', name: 'noop' });
    expect(result.system).toContain('JSON');

    const noTools = openAIToAnthropic(
      {
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'noop' } }],
        tool_choice: 'none',
      },
      'up',
      false,
    );
    expect(noTools.tools).toBeUndefined();
    expect(noTools.tool_choice).toBeUndefined();

    const required = openAIToAnthropic(
      {
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'noop' } }],
        tool_choice: 'required',
      },
      'up',
      false,
    );
    expect(required.tool_choice).toEqual({ type: 'any' });
  });

  it('rejects unsupported n > 1 and empty messages', () => {
    expect(() =>
      openAIToAnthropic({ model: 'm', messages: [{ role: 'user', content: 'hi' }], n: 2 }, 'up', false),
    ).toThrow(/n > 1/);
    expect(() => openAIToAnthropic({ model: 'm', messages: [] }, 'up', false)).toThrow(/messages/);
  });
});

describe('anthropicResponseToOpenAI', () => {
  it('converts text responses and usage (including cache tokens)', () => {
    const result = anthropicResponseToOpenAI(
      {
        id: 'msg_123',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Hello!' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 5 },
      },
      'fallback',
    ) as any;
    expect(result.id).toBe('msg_123');
    expect(result.object).toBe('chat.completion');
    expect(result.model).toBe('claude-sonnet-4-5');
    expect(result.choices[0].message).toEqual({ role: 'assistant', content: 'Hello!' });
    expect(result.choices[0].finish_reason).toBe('stop');
    expect(result.usage).toEqual({
      prompt_tokens: 15,
      completion_tokens: 5,
      total_tokens: 20,
      prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
    });
  });

  it('converts tool_use blocks into OpenAI tool_calls', () => {
    const result = anthropicResponseToOpenAI(
      {
        id: 'msg_tool',
        model: 'claude',
        content: [
          { type: 'text', text: 'Checking...' },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 4, output_tokens: 6 },
      },
      'fallback',
    ) as any;
    expect(result.choices[0].finish_reason).toBe('tool_calls');
    expect(result.choices[0].message.tool_calls).toEqual([
      { id: 'toolu_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } },
    ]);
    expect(result.choices[0].message.content).toBe('Checking...');
    expect(mapStopReason('max_tokens')).toBe('length');
  });
});

describe('parseSSE', () => {
  it('parses events split across chunks, CRLF and multi-line data', async () => {
    const encoder = new TextEncoder();
    const payload =
      'event: message_start\r\ndata: {"type":"message_start"}\r\n\r\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta",\n' +
      'data: "n":1}\n\n' +
      ': keep-alive comment\n\n' +
      'data: [DONE]\n\n';
    // split at awkward byte boundaries
    const bytes = encoder.encode(payload);
    const parts = [bytes.slice(0, 7), bytes.slice(7, 31), bytes.slice(31, 75), bytes.slice(75)];
    const events = [];
    for await (const event of parseSSE(streamFrom(parts))) events.push(event);
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ event: 'message_start', data: '{"type":"message_start"}' });
    expect(events[1]).toEqual({ event: 'content_block_delta', data: '{"type":"content_block_delta",\n"n":1}' });
    expect(events[2]).toEqual({ event: null, data: '[DONE]' });
  });
});

describe('anthropicStreamToOpenAI', () => {
  const events = [
    ['message_start', { type: 'message_start', message: { id: 'msg_stream', model: 'claude-sonnet-4-5', usage: { input_tokens: 9, cache_read_input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'lookup', input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"cat"}' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 1 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } }],
    ['message_stop', { type: 'message_stop' }],
  ];

  function buildAnthropicSse(): string {
    return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
  }

  it('converts Anthropic SSE events into OpenAI chunks with tool calls and usage', async () => {
    const raw = buildAnthropicSse();
    const parts = [raw.slice(0, 40), raw.slice(40, 333), raw.slice(333)];
    const state = createAnthropicStreamState('claude-sonnet-4-5', true);
    const chunks: string[] = [];
    for await (const chunk of anthropicStreamToOpenAI(streamFrom(parts), state)) chunks.push(chunk);

    expect(chunks[chunks.length - 1]).toBe(sseData('[DONE]'));
    expect(state.finished).toBe(true);
    expect(state.usage).toEqual({ prompt_tokens: 10, completion_tokens: 7, total_tokens: 17, cached_tokens: 1, cache_write_tokens: 0 });
    expect(state.id).toBe('msg_stream');

    const parsed = chunks
      .filter((chunk) => chunk !== sseData('[DONE]'))
      .map((chunk) => JSON.parse(chunk.replace(/^data: /, '').trim()));
    expect(parsed[0].choices[0].delta).toEqual({ role: 'assistant', content: '' });
    const text = parsed
      .map((chunk) => chunk.choices[0]?.delta?.content ?? '')
      .join('');
    expect(text).toBe('Hello');
    const toolStart = parsed.find((chunk) => chunk.choices[0]?.delta?.tool_calls);
    expect(toolStart.choices[0].delta.tool_calls[0]).toEqual({
      index: 0,
      id: 'toolu_9',
      type: 'function',
      function: { name: 'lookup', arguments: '' },
    });
    const args = parsed
      .map((chunk) => chunk.choices[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? '')
      .join('');
    expect(args).toBe('{"q":"cat"}');
    const finish = parsed.find((chunk) => chunk.choices[0]?.finish_reason);
    expect(finish.choices[0].finish_reason).toBe('tool_calls');
    const usageChunk = parsed.find((chunk) => chunk.usage);
    expect(usageChunk.choices).toEqual([]);
    expect(usageChunk.usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 7,
      total_tokens: 17,
      prompt_tokens_details: { cached_tokens: 1, cache_write_tokens: 0 },
    });
  });

  it('throws when the upstream stream ends abruptly or reports an error event', async () => {
    const state = createAnthropicStreamState('m', false);
    const truncated = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_x', model: 'm', usage: { input_tokens: 1 } } })}\n\n`;
    const consume = async () => {
      for await (const _chunk of anthropicStreamToOpenAI(streamFrom([truncated]), state)) {
        // consume
      }
    };
    await expect(consume()).rejects.toThrow(/意外中断/);

    const state2 = createAnthropicStreamState('m', false);
    const errorEvent = `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`;
    const consume2 = async () => {
      for await (const _chunk of anthropicStreamToOpenAI(streamFrom([errorEvent]), state2)) {
        // consume
      }
    };
    await expect(consume2()).rejects.toThrow(/Overloaded/);
  });

  it('omits the usage chunk when include_usage is not requested', async () => {
    const state = createAnthropicStreamState('m', false);
    const chunks: string[] = [];
    for await (const chunk of anthropicStreamToOpenAI(streamFrom([buildAnthropicSse()]), state)) chunks.push(chunk);
    const parsed = chunks
      .filter((chunk) => chunk !== sseData('[DONE]'))
      .map((chunk) => JSON.parse(chunk.replace(/^data: /, '').trim()));
    expect(parsed.some((chunk) => chunk.usage)).toBe(false);
  });
});
