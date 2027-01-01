import { afterEach, describe, expect, it } from 'vitest';
import {
  sendJson,
  sendSse,
  sseChunk,
  startMock,
  startTestApp,
  type MockUpstream,
  type TestApp,
} from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup() {
  const app = await startTestApp();
  cleanups.push(() => app.close());
  const mock = async (handler: Parameters<typeof startMock>[0]) => {
    const m = await startMock(handler);
    cleanups.push(() => m.close());
    return m;
  };
  return { app, mock };
}

async function anthroRequest(
  app: TestApp,
  pathname: string,
  body?: unknown,
  key?: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; text: string; json: any; headers: Headers }> {
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    ...extraHeaders,
  };
  if (key) headers['x-api-key'] = key;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${app.baseUrl}/v1${pathname}`, {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json, headers: res.headers };
}

function parseSseEvents(raw: string): Array<{ event: string | null; data: any }> {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event: string | null = null;
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      const rawData = dataLines.join('\n');
      let data: any = rawData;
      try {
        data = JSON.parse(rawData);
      } catch {
        // keep raw string
      }
      return { event, data };
    });
}

describe('Anthropic /v1/messages endpoint', () => {
  it('serves Anthropic clients from an OpenAI upstream (non-stream, tools, thinking, auth headers)', async () => {
    const { app, mock } = await setup();
    const upstream = await mock((req, res) => {
      expect(req.headers.authorization).toBe('Bearer upstream-openai-key');
      sendJson(res, 200, {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-upstream',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              reasoning_content: '让我想一下天气',
              content: '好的，我来查一下天气。',
              tool_calls: [
                { id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 32, completion_tokens: 18, total_tokens: 50 },
      });
    });

    await app.login();
    const provider = await app.createProvider({
      name: 'OpenAI Compatible',
      type: 'openai',
      baseUrl: `${upstream.url}/v1`,
      apiKey: 'upstream-openai-key',
    });
    const model = await app.createModel({ name: 'claude-my-model' });
    await app.addRoute(model.id, { providerId: provider.id, upstreamModel: 'gpt-upstream' });
    const { key } = await app.createKey({ name: 'anthro-key' });

    const res = await anthroRequest(
      app,
      '/messages',
      {
        model: 'claude-my-model',
        max_tokens: 512,
        system: [{ type: 'text', text: '你是一个助手', cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: '北京天气如何' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '之前的结果如下' },
              { type: 'tool_use', id: 'tool_prev', name: 'get_weather', input: { city: '北京' } },
            ],
          },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_prev', content: '晴天 20度' }] },
        ],
        tools: [
          {
            name: 'get_weather',
            description: '查询天气',
            input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        ],
        tool_choice: { type: 'tool', name: 'get_weather' },
      },
      key,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('request-id')).toBeTruthy();
    expect(res.json.type).toBe('message');
    expect(res.json.role).toBe('assistant');
    expect(res.json.id).toMatch(/^msg_/);
    expect(res.json.content).toEqual([
      { type: 'thinking', thinking: '让我想一下天气', signature: '' },
      { type: 'text', text: '好的，我来查一下天气。' },
      { type: 'tool_use', id: 'call_abc', name: 'get_weather', input: { city: '北京' } },
    ]);
    expect(res.json.stop_reason).toBe('tool_use');
    expect(res.json.usage).toEqual({ input_tokens: 32, output_tokens: 18 });

    // Verify the upstream received a proper OpenAI Chat Completions request.
    expect(upstream.requests).toHaveLength(1);
    const sent = upstream.requests[0].body;
    expect(sent.model).toBe('gpt-upstream');
    expect(sent.max_tokens).toBe(512);
    expect(sent.stream).toBe(false);
    expect(sent.messages[0]).toEqual({ role: 'system', content: '你是一个助手' });
    const roles = sent.messages.map((m: any) => m.role);
    expect(roles).toContain('tool');
    const toolMsg = sent.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg).toMatchObject({ tool_call_id: 'tool_prev', content: '晴天 20度' });
    const asstTool = sent.messages.find((m: any) => Array.isArray(m.tool_calls));
    expect(asstTool.tool_calls[0]).toMatchObject({ id: 'tool_prev', type: 'function' });
    expect(JSON.parse(asstTool.tool_calls[0].function.arguments)).toEqual({ city: '北京' });
    expect(sent.tools[0]).toEqual({
      type: 'function',
      function: {
        name: 'get_weather',
        description: '查询天气',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    });
    expect(sent.tool_choice).toEqual({ type: 'function', function: { name: 'get_weather' } });
  });

  it('streams OpenAI SSE upstream into Anthropic Messages SSE with tool calls and final usage', async () => {
    const { app, mock } = await setup();
    const base = { id: 'chatcmpl-s', object: 'chat.completion.chunk', created: 1, model: 'gpt-upstream' };
    const upstream = await mock((_req, res) => {
      sendSse(res, [
        sseChunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
        sseChunk({ ...base, choices: [{ index: 0, delta: { content: '先' }, finish_reason: null }] }),
        sseChunk({ ...base, choices: [{ index: 0, delta: { content: '查询' }, finish_reason: null }] }),
        sseChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: 'call_w1', type: 'function', function: { name: 'weather', arguments: '{"city":"上' } }] },
              finish_reason: null,
            },
          ],
        }),
        sseChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '海"}' } }] },
              finish_reason: null,
            },
          ],
        }),
        sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
        sseChunk({
          id: base.id,
          object: 'chat.completion.chunk',
          created: 1,
          model: base.model,
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 25, total_tokens: 45 },
        }),
        { data: 'data: [DONE]\n\n' },
      ]);
    });

    await app.login();
    const provider = await app.createProvider({
      name: 'OAI Stream',
      type: 'openai',
      baseUrl: `${upstream.url}/v1`,
      apiKey: 'up-key',
    });
    const model = await app.createModel({ name: 'stream-anthro' });
    await app.addRoute(model.id, { providerId: provider.id, upstreamModel: 'gpt-upstream' });
    const { key } = await app.createKey({ name: 'k' });

    const res = await anthroRequest(
      app,
      '/messages',
      { model: 'stream-anthro', max_tokens: 100, stream: true, messages: [{ role: 'user', content: '天气' }] },
      key,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.text).not.toContain('[DONE]');

    const events = parseSseEvents(res.text);
    expect(events[0].event).toBe('message_start');
    expect(events[events.length - 1].event).toBe('message_stop');
    expect(events.every((e) => e.event === e.data.type)).toBe(true);

    // Text block came before tool block and was properly closed.
    const blockStarts = events.filter((e) => e.event === 'content_block_start').map((e) => e.data.content_block);
    expect(blockStarts[0]).toMatchObject({ type: 'text' });
    expect(blockStarts[1]).toMatchObject({ type: 'tool_use', id: 'call_w1', name: 'weather' });

    const textDeltas = events
      .filter((e) => e.data.delta?.type === 'text_delta')
      .map((e) => e.data.delta.text)
      .join('');
    expect(textDeltas).toBe('先查询');

    const jsonDeltas = events
      .filter((e) => e.data.delta?.type === 'input_json_delta')
      .map((e) => e.data.delta.partial_json)
      .join('');
    expect(jsonDeltas).toBe('{"city":"上海"}');

    const msgDelta = events.find((e) => e.event === 'message_delta');
    expect(msgDelta?.data.delta.stop_reason).toBe('tool_use');
    expect(msgDelta?.data.usage).toMatchObject({ input_tokens: 20, output_tokens: 25 });

    // Logs record Messages endpoint with usage for TPS calculations.
    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log.endpoint).toBe('messages');
    expect(log.totalTokens).toBe(45);
  });

  it('passes through native Anthropic upstream verbatim (headers, tools, non-stream & stream usage)', async () => {
    const { app, mock } = await setup();
    const nativeStreamEvents = [
      sseChunk({ type: 'message_start', message: { id: 'msg_native1', type: 'message', role: 'assistant', model: 'claude-up', content: [], usage: { input_tokens: 12, output_tokens: 0 } } }),
      sseChunk({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sseChunk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '原生 Claude 回复' } }),
      sseChunk({ type: 'content_block_stop', index: 0 }),
      sseChunk({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } }),
      sseChunk({ type: 'message_stop' }),
    ];

    const upstream = await mock((req, res) => {
      // Must use upstream API key, never Prism's client key.
      expect(req.headers['x-api-key']).toBe('anthropic-upstream-secret');
      expect(req.headers['anthropic-beta']).toBe('claude-code-20250219');
      if (req.body.stream) {
        sendSse(res, nativeStreamEvents.map((data) => {
          const parsed = JSON.parse(data.replace(/^data: /, '').trim());
          return `event: ${parsed.type}\n${data}`;
        }));
      } else {
        sendJson(res, 200, {
          id: 'msg_native_nonstream',
          type: 'message',
          role: 'assistant',
          model: req.body.model,
          content: [{ type: 'text', text: 'native non-stream' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 15, output_tokens: 8 },
        });
      }
    });

    await app.login();
    const provider = await app.createProvider({
      name: 'Native Anthropic',
      type: 'anthropic',
      baseUrl: upstream.url,
      apiKey: 'anthropic-upstream-secret',
    });
    const model = await app.createModel({ name: 'claude-native' });
    await app.addRoute(model.id, { providerId: provider.id, upstreamModel: 'claude-up' });
    const { key } = await app.createKey({ name: 'client-key' });

    const nonStream = await anthroRequest(
      app,
      '/messages',
      { model: 'claude-native', max_tokens: 200, messages: [{ role: 'user', content: 'hi' }] },
      key,
      { 'anthropic-beta': 'claude-code-20250219' },
    );
    expect(nonStream.status).toBe(200);
    expect(nonStream.json.id).toBe('msg_native_nonstream');
    expect(nonStream.json.model).toBe('claude-up'); // native passthrough keeps upstream model field
    expect(nonStream.json.usage).toEqual({ input_tokens: 15, output_tokens: 8 });
    expect(upstream.requests[0].body.max_tokens).toBe(200);
    expect(upstream.requests[0].body.model).toBe('claude-up');
    expect(upstream.requests[0].headers['anthropic-version']).toBe('2023-06-01');

    const stream = await anthroRequest(
      app,
      '/messages',
      { model: 'claude-native', max_tokens: 200, stream: true, messages: [{ role: 'user', content: 'hi stream' }] },
      key,
      { 'anthropic-beta': 'claude-code-20250219' },
    );
    expect(stream.status).toBe(200);
    const parsed = parseSseEvents(stream.text);
    expect(parsed[0].data.message.id).toBe('msg_native1');
    expect(parsed[parsed.length - 1].event).toBe('message_stop');
    expect(parsed.find((e) => e.data.delta?.text === '原生 Claude 回复')).toBeTruthy();

    const logs = (await app.admin('GET', '/logs?limit=2')).data.items;
    const streamLog = logs[0];
    expect(streamLog.promptTokens).toBe(12);
    expect(streamLog.completionTokens).toBe(9);
  });

  it('emits Anthropic error format, enforces key model allowlist, supports count_tokens and failover', async () => {
    const { app, mock } = await setup();
    const badUpstream = await mock((_req, res) =>
      sendJson(res, 503, { error: { message: 'overloaded', type: 'server_error' } }),
    );
    const goodUpstream = await mock((_req, res) =>
      sendJson(res, 200, {
        id: 'ok1', object: 'chat.completion', created: 1, model: 'up',
        choices: [{ index: 0, message: { role: 'assistant', content: 'failover ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }),
    );

    await app.login();
    const pBad = await app.createProvider({ name: 'BadA', type: 'openai', baseUrl: `${badUpstream.url}/v1`, apiKey: 'k1' });
    const pGood = await app.createProvider({ name: 'GoodB', type: 'openai', baseUrl: `${goodUpstream.url}/v1`, apiKey: 'k2' });
    const model = await app.createModel({ name: 'm-failover' });
    await app.addRoute(model.id, { providerId: pBad.id, upstreamModel: 'a', priority: 1 });
    await app.addRoute(model.id, { providerId: pGood.id, upstreamModel: 'b', priority: 2 });
    const { key } = await app.createKey({ name: 'limited', allowedModels: ['m-failover'] });

    // Missing auth -> Anthropic 401 error JSON.
    const noAuth = await anthroRequest(app, '/messages', { model: 'm-failover', messages: [{ role: 'user', content: 'hi' }] });
    expect(noAuth.status).toBe(401);
    expect(noAuth.json).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });

    // Disallowed model -> Anthropic 403 permission_error.
    const mOther = await app.createModel({ name: 'm-other' });
    await app.addRoute(mOther.id, { providerId: pGood.id, upstreamModel: 'b' });
    const denied = await anthroRequest(
      app,
      '/messages',
      { model: 'm-other', messages: [{ role: 'user', content: 'hi' }] },
      key,
    );
    expect(denied.status).toBe(403);
    expect(denied.json).toMatchObject({ type: 'error', error: { type: 'permission_error' } });

    // Failover 503 -> 200 via Anthropic Messages format.
    const ok = await anthroRequest(
      app,
      '/messages',
      { model: 'm-failover', max_tokens: 64, messages: [{ role: 'user', content: '你好' }] },
      key,
    );
    expect(ok.status).toBe(200);
    expect(ok.json.type).toBe('message');
    expect(ok.json.content).toEqual([{ type: 'text', text: 'failover ok' }]);
    expect(ok.json.usage).toEqual({ input_tokens: 5, output_tokens: 3 });

    // count_tokens works with Anthropic headers.
    const ct = await anthroRequest(app, '/messages/count_tokens', {
      model: 'm-failover',
      messages: [{ role: 'user', content: '你好世界，hello world' }],
    }, key);
    expect(ct.status).toBe(200);
    expect(ct.json.input_tokens).toBeGreaterThan(5);
  });
});
