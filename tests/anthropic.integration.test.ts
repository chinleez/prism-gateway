import { afterEach, describe, expect, it } from 'vitest';
import {
  chatCompletion,
  sendJson,
  sendSse,
  sseChunk,
  startMock,
  startTestApp,
  type MockUpstream,
} from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function anthropicEvents(): string[] {
  const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  return [
    event('message_start', {
      type: 'message_start',
      message: { id: 'msg_stream_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 0 } },
    }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    { data: event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }), delayMs: 5 } as any,
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }),
    event('message_stop', { type: 'message_stop' }),
  ];
}

describe('Anthropic native provider integration', () => {
  async function setup() {
    let failNext = false;
    const anthropic = await startMock((req, res) => {
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        sendJson(res, 200, { data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }] });
        return;
      }
      if (req.url !== '/v1/messages') {
        sendJson(res, 404, { error: { message: `unexpected path ${req.url}` } });
        return;
      }
      if (req.body?.model === 'claude-overloaded' || failNext) {
        sendJson(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
        return;
      }
      if (req.body?.model === 'claude-reject') {
        sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens must be positive' } });
        return;
      }
      if (req.body?.stream) {
        sendSse(res, anthropicEvents());
        return;
      }
      if (req.body?.tools) {
        sendJson(res, 200, {
          id: 'msg_tool_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: 'toolu_abc', name: 'get_weather', input: { city: 'Shanghai' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 20, output_tokens: 8 },
        });
        return;
      }
      sendJson(res, 200, {
        id: 'msg_basic_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Hello from Claude' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 12, output_tokens: 4 },
      });
    });
    const openai = await startMock((_req, res) => sendJson(res, 200, chatCompletion('from-openai-backup')));
    const app = await startTestApp();
    cleanups.push(() => app.close(), () => anthropic.close(), () => openai.close());
    await app.login();
    const providerAnthropic = await app.createProvider({
      name: 'Claude Official',
      type: 'anthropic',
      baseUrl: anthropic.url,
      apiKey: 'sk-ant-api03-secret-key-9999',
    });
    const providerOpenAI = await app.createProvider({
      name: 'OpenAI Backup',
      type: 'openai',
      baseUrl: `${openai.url}/v1`,
      apiKey: 'sk-openai-backup',
    });
    const model = await app.createModel({ name: 'claude-sonnet', displayName: 'Claude Sonnet' });
    await app.addRoute(model.id, { providerId: providerAnthropic.id, upstreamModel: 'claude-sonnet-4-5', priority: 1 });
    await app.addRoute(model.id, { providerId: providerOpenAI.id, upstreamModel: 'gpt-4o-backup', priority: 2 });
    const { key } = await app.createKey({ name: 'claude-key' });
    return { app, anthropic: anthropic as MockUpstream, openai: openai as MockUpstream, providerAnthropic, providerOpenAI, model, key, setFailNext: (v: boolean) => (failNext = v) };
  }

  it('tests connectivity and fetches remote model ids', async () => {
    const { app, providerAnthropic } = await setup();
    const test = await app.admin('POST', `/providers/${providerAnthropic.id}/test`);
    expect(test.status).toBe(200);
    expect(test.data).toMatchObject({ ok: true, httpStatus: 200, modelCount: 2 });
    const remote = await app.admin('GET', `/providers/${providerAnthropic.id}/remote-models`);
    expect(remote.status).toBe(200);
    expect(remote.data.models).toEqual(['claude-haiku-4-5', 'claude-sonnet-4-5']);
  });

  it('converts a non-streaming chat request/response, including tools and tool results', async () => {
    const { app, anthropic, key } = await setup();
    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: {
        model: 'claude-sonnet',
        max_tokens: 512,
        temperature: 0.4,
        messages: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'What is the weather in Shanghai?' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_prev', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Beijing"}' } }] },
          { role: 'tool', tool_call_id: 'call_prev', content: '{"temp": 20}' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
          },
        ],
        tool_choice: 'auto',
      },
    });
    expect(response.status).toBe(200);
    expect(anthropic.requests).toHaveLength(1);
    const upstreamReq = anthropic.requests[0];
    expect(upstreamReq.url).toBe('/v1/messages');
    expect(upstreamReq.headers['x-api-key']).toBe('sk-ant-api03-secret-key-9999');
    expect(upstreamReq.headers['anthropic-version']).toBe('2023-06-01');
    expect(upstreamReq.headers.authorization).toBeUndefined();
    expect(upstreamReq.body).toEqual({
      model: 'claude-sonnet-4-5',
      max_tokens: 512,
      temperature: 0.4,
      system: 'You are helpful.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'What is the weather in Shanghai?' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_prev', name: 'get_weather', input: { city: 'Beijing' } }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_prev', content: '{"temp": 20}' }] },
      ],
      tools: [{ name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
      tool_choice: { type: 'auto' },
    });

    expect(response.data).toMatchObject({
      id: 'msg_tool_1',
      object: 'chat.completion',
      model: 'claude-sonnet-4-5',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'toolu_abc', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
    });

    // Plain text response
    const plain = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'Hi' }] },
    });
    expect(plain.status).toBe(200);
    expect(plain.data.choices[0].message).toEqual({ role: 'assistant', content: 'Hello from Claude' });
    expect(plain.data.usage).toEqual({ prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });
    expect(anthropic.requests[1].body.max_tokens).toBe(4096);

    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ providerName: 'Claude Official', upstreamModel: 'claude-sonnet-4-5', promptTokens: 12, completionTokens: 4, attempts: 1, success: true });
  });

  it('streams Anthropic events as OpenAI chunks and logs usage', async () => {
    const { app, anthropic, openai, key } = await setup();
    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: {
        model: 'claude-sonnet',
        messages: [{ role: 'user', content: 'Hi' }],
        stream: true,
        stream_options: { include_usage: true },
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(anthropic.requests[0].body.stream).toBe(true);
    expect(openai.requests).toHaveLength(0);

    const dataLines = response.text
      .split('\n\n')
      .map((block) => block.trim())
      .filter((block) => block.startsWith('data: '))
      .map((block) => block.slice(6));
    expect(dataLines[dataLines.length - 1]).toBe('[DONE]');
    const chunks = dataLines.slice(0, -1).map((line) => JSON.parse(line));
    expect(chunks[0].id).toBe('msg_stream_1');
    expect(chunks[0].object).toBe('chat.completion.chunk');
    expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '' });
    expect(chunks.map((c: any) => c.choices[0]?.delta?.content ?? '').join('')).toBe('Hello');
    expect(chunks.find((c: any) => c.choices[0]?.finish_reason)?.choices[0].finish_reason).toBe('stop');
    const usageChunk = chunks.find((c: any) => c.usage);
    expect(usageChunk.choices).toEqual([]);
    expect(usageChunk.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 5,
      total_tokens: 17,
      prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 0 },
    });

    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ providerName: 'Claude Official', statusCode: 200, success: true, stream: true, totalTokens: 17, promptTokens: 12, completionTokens: 5, cachedTokens: 2 });
  });

  it('fails over from an overloaded Anthropic route to an OpenAI-compatible route', async () => {
    const { app, anthropic, openai, key } = await setup();
    // Make the first route use the upstream model that returns 529.
    const models = (await app.admin('GET', '/models')).data;
    const route = models[0].routes.find((r: any) => r.providerName === 'Claude Official');
    const patched = await app.admin('PATCH', `/routes/${route.id}`, { upstreamModel: 'claude-overloaded' });
    expect(patched.status).toBe(200);

    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'Hi' }] },
    });
    expect(response.status).toBe(200);
    expect(response.data.choices[0].message.content).toBe('from-openai-backup');
    expect(anthropic.requests).toHaveLength(1);
    expect(openai.requests).toHaveLength(1);
    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ providerName: 'OpenAI Backup', attempts: 2, success: true });
  });

  it('passes through non-retryable Anthropic 400 errors as OpenAI errors without failover', async () => {
    const { app, openai, key } = await setup();
    const models = (await app.admin('GET', '/models')).data;
    const route = models[0].routes.find((r: any) => r.providerName === 'Claude Official');
    const patched = await app.admin('PATCH', `/routes/${route.id}`, { upstreamModel: 'claude-reject' });
    expect(patched.status).toBe(200);

    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'Hi' }] },
    });
    expect(response.status).toBe(400);
    expect(response.data.error).toMatchObject({
      message: 'max_tokens must be positive',
      type: 'invalid_request_error',
      code: 'invalid_request_error',
    });
    expect(openai.requests).toHaveLength(0);
    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ statusCode: 400, success: false, providerName: 'Claude Official', attempts: 1 });
  });

  it('rejects n > 1 on Anthropic routes locally without calling the upstream', async () => {
    const { app, anthropic, openai, key } = await setup();
    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-sonnet', n: 2, messages: [{ role: 'user', content: 'Hi' }] },
    });
    expect(response.status).toBe(400);
    expect(response.data.error.message).toContain('n > 1');
    expect(anthropic.requests).toHaveLength(0);
    expect(openai.requests).toHaveLength(0);
    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ statusCode: 400, success: false, attempts: 1 });
  });
});
