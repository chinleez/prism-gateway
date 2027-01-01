import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, sendSse, sseChunk, startMock, startTestApp, type TestApp } from './helpers.js';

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

async function v1(app: TestApp, path: string, body: unknown, key: string) {
  const res = await fetch(`${app.baseUrl}/v1${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}

describe('OpenAI Responses API (/v1/responses)', () => {
  it('passes through native /responses non-stream and stream on OpenAI upstreams and records usage', async () => {
    const { app, mock } = await setup();
    const upstream = await mock((req, res) => {
      expect(req.url).toBe('/v1/responses');
      if (req.body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (type: string, data: Record<string, unknown>) =>
          res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        send('response.created', { response: { id: 'resp_s1', status: 'in_progress' } });
        send('response.output_text.delta', { item_id: 'm1', output_index: 0, delta: 'native stream' });
        send('response.completed', {
          response: {
            id: 'resp_s1',
            status: 'completed',
            output: [],
            usage: { input_tokens: 14, output_tokens: 9, total_tokens: 23 },
          },
        });
        res.end();
        return;
      }
      sendJson(res, 200, {
        id: 'resp_native1',
        object: 'response',
        created_at: 1,
        status: 'completed',
        model: req.body.model,
        output: [
          { type: 'message', id: 'm1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'native response', annotations: [] }] },
        ],
        usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
      });
    });

    await app.login();
    const p = await app.createProvider({ name: 'RouterPlusLike', type: 'openai', baseUrl: `${upstream.url}/v1`, apiKey: 'tm_vk_test' });
    const m = await app.createModel({ name: 'gpt-resp-model' });
    await app.addRoute(m.id, { providerId: p.id, upstreamModel: 'gpt-upstream-resp' });
    const { key } = await app.createKey({ name: 'codex-key' });

    const non = await v1(app, '/responses', { model: 'gpt-resp-model', input: 'hi', store: false }, key);
    expect(non.status).toBe(200);
    expect(non.json.id).toBe('resp_native1');
    expect(non.json.output[0].content[0].text).toBe('native response');
    expect(upstream.requests[0].body.model).toBe('gpt-upstream-resp');

    const stream = await v1(app, '/responses', { model: 'gpt-resp-model', input: 'hi stream', stream: true }, key);
    expect(stream.status).toBe(200);
    expect(stream.text).toContain('response.completed');
    expect(stream.text).toContain('native stream');
    expect(stream.text).not.toContain('[DONE]');

    const logs = (await app.admin('GET', '/logs?limit=5')).data.items;
    expect(logs[0]).toMatchObject({ endpoint: 'responses', promptTokens: 14, completionTokens: 9, totalTokens: 23 });
    expect(logs[1]).toMatchObject({ endpoint: 'responses', promptTokens: 12, completionTokens: 7 });
  });

  it('falls back to chat bridge on same OpenAI provider when /responses returns 404, and bridges Anthropic upstream too', async () => {
    const { app, mock } = await setup();
    const chatOnlyUpstream = await mock((req, res) => {
      if (req.url === '/v1/responses') {
        sendJson(res, 404, { error: { message: 'not found', type: 'not_found' } });
        return;
      }
      if (req.url === '/v1/chat/completions') {
        sendJson(res, 200, {
          id: 'c1', object: 'chat.completion', created: 1, model: req.body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'bridged chat reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        });
        return;
      }
      sendJson(res, 404, {});
    });

    const anthroUpstream = await mock((req, res) => {
      expect(req.url).toBe('/v1/messages');
      if (req.body.stream) {
        sendSse(res, [
          sseChunk({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: req.body.model, content: [], usage: { input_tokens: 11, output_tokens: 0 } } }),
          sseChunk({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
          sseChunk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '来自' } }),
          sseChunk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude 桥接' } }),
          sseChunk({ type: 'content_block_stop', index: 0 }),
          sseChunk({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } }),
          sseChunk({ type: 'message_stop' }),
        ]);
        return;
      }
      sendJson(res, 200, {
        id: 'msg_1', type: 'message', role: 'assistant', model: req.body.model,
        content: [{ type: 'text', text: 'anthropic bridge non-stream' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 9, output_tokens: 6 },
      });
    });

    await app.login();
    const pOai = await app.createProvider({ name: 'ChatOnlyOAI', type: 'openai', baseUrl: `${chatOnlyUpstream.url}/v1`, apiKey: 'k1' });
    const pAnt = await app.createProvider({ name: 'AnthroBridge', type: 'anthropic', baseUrl: anthroUpstream.url, apiKey: 'sk-ant-live' });
    const mOai = await app.createModel({ name: 'oai-chat-only' });
    await app.addRoute(mOai.id, { providerId: pOai.id, upstreamModel: 'up-oai' });
    const mAnt = await app.createModel({ name: 'ant-claude' });
    await app.addRoute(mAnt.id, { providerId: pAnt.id, upstreamModel: 'claude-up' });
    const { key } = await app.createKey({ name: 'k' });

    // 1. OpenAI upstream without /responses -> auto bridge on the same provider.
    const r1 = await v1(app, '/responses', { model: 'oai-chat-only', input: 'hello', stream: false, max_output_tokens: 100 }, key);
    expect(r1.status).toBe(200);
    expect(r1.json.object).toBe('response');
    expect(r1.json.status).toBe('completed');
    expect(r1.json.output_text).toBe('bridged chat reply');
    expect(r1.json.usage).toMatchObject({ input_tokens: 15, output_tokens: 5, total_tokens: 20 });
    // Bridge fallback must record ONE log row for the client request (not a 404 failure row + a 200 row).
    const logsAfterBridge = (await app.admin('GET', '/logs')).data.items;
    expect(logsAfterBridge).toHaveLength(1);
    expect(logsAfterBridge[0]).toMatchObject({ success: true, statusCode: 200, endpoint: 'responses' });
    expect(chatOnlyUpstream.requests).toHaveLength(2); // 1 native 404 + 1 bridge chat 200
    expect(chatOnlyUpstream.requests[1].url).toBe('/v1/chat/completions');
    expect(chatOnlyUpstream.requests[1].body.max_tokens).toBe(100);

    // 2. Anthropic upstream -> non-stream bridge.
    const r2 = await v1(
      app,
      '/responses',
      {
        model: 'ant-claude',
        instructions: '你是助手',
        input: [{ role: 'user', content: [{ type: 'input_text', text: '你好 Claude' }] }],
        max_output_tokens: 256,
        tools: [{ type: 'function', name: 'lookup', description: '查', parameters: { type: 'object', properties: {} } }],
      },
      key,
    );
    expect(r2.status).toBe(200);
    expect(r2.json.object).toBe('response');
    expect(r2.json.model).toBe('ant-claude');
    expect(r2.json.output.some((item: any) => item.type === 'message' && item.content[0].text === 'anthropic bridge non-stream')).toBe(true);
    expect(anthroUpstream.requests[0].body.max_tokens).toBe(256);
    expect(anthroUpstream.requests[0].body.system).toBe('你是助手');
    expect(anthroUpstream.requests[0].body.tools[0].name).toBe('lookup');

    // 3. Anthropic upstream -> streaming bridge (OpenAI Responses SSE).
    const r3 = await v1(app, '/responses', { model: 'ant-claude', input: 'stream please', stream: true }, key);
    expect(r3.status).toBe(200);
    expect(r3.text).toContain('response.created');
    expect(r3.text).toContain('response.completed');
    expect(r3.text).not.toContain('[DONE]');
    const deltas = [...r3.text.matchAll(/event: response\.output_text\.delta\ndata: ([^\n]+)/g)]
      .map((m) => JSON.parse(m[1]).delta)
      .join('');
    expect(deltas).toBe('来自Claude 桥接');
    const completedMatch = r3.text.match(/event: response\.completed\ndata: ([^\n]+)/);
    expect(completedMatch).not.toBeNull();
    const completed = JSON.parse(completedMatch![1]);
    expect(completed.response.status).toBe('completed');
    expect(completed.response.usage).toMatchObject({ input_tokens: 11, output_tokens: 8 });
  });
});

describe('Images API (/v1/images/generations)', () => {
  it('passes through image generation to OpenAI routes and rejects Anthropic-only models cleanly', async () => {
    const { app, mock } = await setup();
    const imageUpstream = await mock((req, res) => {
      expect(req.url).toBe('/v1/images/generations');
      sendJson(res, 200, {
        created: 1,
        data: [{ b64_json: 'aGVsbG8tYnl0ZXM=' }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
    });
    const anthroUpstream = await mock((_req, res) => sendJson(res, 500, {}));

    await app.login();
    const pOai = await app.createProvider({ name: 'OAI Image', type: 'openai', baseUrl: `${imageUpstream.url}/v1`, apiKey: 'k1' });
    const pAnt = await app.createProvider({ name: 'OnlyAnthro', type: 'anthropic', baseUrl: anthroUpstream.url, apiKey: 'k2' });
    const mImg = await app.createModel({ name: 'image-model' });
    await app.addRoute(mImg.id, { providerId: pOai.id, upstreamModel: 'gpt-image-1' });
    const mTextOnly = await app.createModel({ name: 'anthro-only' });
    await app.addRoute(mTextOnly.id, { providerId: pAnt.id, upstreamModel: 'claude-1' });
    const { key } = await app.createKey({ name: 'img-key' });

    const res = await v1(app, '/images/generations', { model: 'image-model', prompt: 'a prism', size: '1024x1024', response_format: 'b64_json' }, key);
    expect(res.status).toBe(200);
    expect(res.json.data[0].b64_json).toBe('aGVsbG8tYnl0ZXM=');
    expect(imageUpstream.requests[0].body.model).toBe('gpt-image-1');
    expect(imageUpstream.requests[0].body.size).toBe('1024x1024');

    const logs = (await app.admin('GET', '/logs?limit=5')).data.items;
    expect(logs[0]).toMatchObject({ endpoint: 'images.generations', totalTokens: 15 });

    const bad = await v1(app, '/images/generations', { model: 'anthro-only', prompt: 'hi' }, key);
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe('unsupported_endpoint');
  });
});

describe('failover request logging contract for images', () => {
  it('logs exactly one success row per failed-over image request', async () => {
    const { app, mock } = await setup();
    const bad = await mock((_req, res) => sendJson(res, 503, { error: { message: 'busy' } }));
    const good = await mock((_req, res) =>
      sendJson(res, 200, { created: 1, data: [{ b64_json: 'aGk=' }], usage: { total_tokens: 5 } }),
    );
    await app.login();
    const pBad = await app.createProvider({ name: 'ImgBad', type: 'openai', baseUrl: `${bad.url}/v1`, apiKey: 'k' });
    const pGood = await app.createProvider({ name: 'ImgGood', type: 'openai', baseUrl: `${good.url}/v1`, apiKey: 'k' });
    const m = await app.createModel({ name: 'img-failover' });
    await app.addRoute(m.id, { providerId: pBad.id, upstreamModel: 'u1', priority: 1 });
    await app.addRoute(m.id, { providerId: pGood.id, upstreamModel: 'u2', priority: 2 });
    const { key } = await app.createKey({ name: 'k' });

    for (let i = 0; i < 3; i++) {
      const r = await v1(app, '/images/generations', { model: 'img-failover', prompt: 'cat' }, key);
      expect(r.status).toBe(200);
    }
    const logs = (await app.admin('GET', '/logs')).data.items;
    expect(logs).toHaveLength(3);
    expect(logs.every((l: any) => l.success === true && l.attempts === 2 && l.providerName === 'ImgGood')).toBe(true);

    const stats = (await app.admin('GET', '/stats?range=24h')).data;
    expect(stats.totals.requests).toBe(3);
    expect(stats.totals.errors).toBe(0);
  });
});
